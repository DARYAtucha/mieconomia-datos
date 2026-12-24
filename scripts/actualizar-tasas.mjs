// Consulta las tasas de El Toque (API v2) y publica tasas.json (mismo formato que tu API de Cloudflare).
// Mantiene un historial diario para calcular la variación contra ayer y la gráfica de tendencia.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const OUT = process.argv[2] || 'datos-out';
const TOKEN = (process.env.ELTOQUE_TOKEN || '').trim();
const DIAS = 7;            // días de la gráfica de tendencia
const GUARDAR_DIAS = 40;   // días que se conservan en el historial
const API = 'https://tasas.eltoque.com/v2';
const CUBA_UTC = -4;       // hora fija de Cuba (UTC-4): no depende del cambio de horario del servidor ni del teléfono
const ALIAS = { EUR: 'ECU' };   // la app usa ECU para el euro

if (!TOKEN) {
  console.error('Falta el secret ELTOQUE_TOKEN (Settings > Secrets and variables > Actions).');
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });

const pad = (n) => String(n).padStart(2, '0');
const enCuba = (ms) => new Date(ms + CUBA_UTC * 3600e3);   // usar getUTC* sobre este objeto
const fechaCuba = (ms) => { const d = enCuba(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const horaCuba = (ms) => { const d = enCuba(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const restarDias = (fecha, n) => {
  const [y, m, d] = fecha.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d) - n * 86400e3);
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 10000) / 100 : 0);

async function pedir(ruta) {
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const r = await fetch(API + ruta, { headers: { accept: 'application/json', Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(20000) });
      if (r.status === 429) throw new Error('429: límite de peticiones de El Toque');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (intento === 3) throw e;
      await sleep(1500 * intento);
    }
  }
}

async function main() {
  const ahora = Date.now();
  const hoy = fechaCuba(ahora);

  const respuesta = await pedir('/tasas');
  const actuales = (respuesta.tasas || []).filter((x) => x.moneda && x.moneda !== 'MLC' && Number(x.valor) > 0);
  if (!actuales.length) throw new Error('El Toque no devolvió tasas');

  // ---- historial diario ----
  const histPath = path.join(OUT, 'historial.json');
  let hist = {};
  try { hist = JSON.parse(fs.readFileSync(histPath, 'utf8')); } catch { hist = {}; }
  hist.valores = hist.valores || {};
  delete hist.sin_datos;   // ya no se usa con la v2
  const guardar = (moneda, fecha, v) => {
    const code = ALIAS[moneda] || moneda;
    const n = Number(v);
    if (code === 'MLC' || !Number.isFinite(n) || n <= 0) return;
    (hist.valores[code] = hist.valores[code] || {})[fecha] = n;
  };

  // El histórico de la v2 trae todos los días en una sola petición: se pide una vez al día
  if (hist.historico_v2 !== hoy) {
    try {
      await sleep(1200);   // máximo 1 petición por segundo
      const h = await pedir(`/historico?desde=${restarDias(hoy, DIAS - 1)}&hasta=${hoy}`);
      for (const m of h.monedas || []) for (const d of m.dias || []) guardar(m.moneda, d.fecha, d.valor);
      hist.historico_v2 = hoy;
    } catch (e) {
      console.warn(`No se pudo traer el histórico: ${e.message}`);
    }
  }
  for (const x of actuales) guardar(x.moneda, hoy, x.valor);   // lo actual manda para hoy

  // limpia lo viejo
  const limite = restarDias(hoy, GUARDAR_DIAS);
  for (const code of Object.keys(hist.valores)) {
    for (const f of Object.keys(hist.valores[code])) if (f < limite) delete hist.valores[code][f];
  }

  // ---- tasas.json ----
  const tasas = {};
  for (const x of actuales) {
    const code = ALIAS[x.moneda] || x.moneda;
    const valor = Number(x.valor);
    const desde = restarDias(hoy, DIAS - 1);
    const fechas = Object.keys(hist.valores[code] || {}).filter((f) => f >= desde && f <= hoy).sort();
    const serie = fechas.map((f) => ({ fecha: f, valor: hist.valores[code][f] }));
    const ayer = serie.length >= 2 ? serie[serie.length - 2].valor : 0;
    const primero = serie.length >= 2 ? serie[0].valor : 0;
    const cambioPeriodo = pct(valor, primero);
    tasas[code] = {
      valor,
      cambio_vs_ayer_pct: pct(valor, ayer),
      cambio_periodo_pct: cambioPeriodo,
      tendencia: cambioPeriodo > 0.05 ? 'sube' : cambioPeriodo < -0.05 ? 'baja' : 'estable',
      serie,
      nombre: x.nombre,
      tipo: x.tipo,
    };
  }

  const snapshot = { fecha: hoy, hora: horaCuba(ahora) };

  // ---- BCC (oficial) ----
  let bcc = null;
  try {
    await sleep(1200);
    bcc = (await pedir('/tasas-formales')).oficial_bcc || null;
  } catch (e) {
    console.warn(`No se pudo traer el BCC: ${e.message}`);
    try { bcc = JSON.parse(fs.readFileSync(path.join(OUT, 'tasas.json'), 'utf8')).bcc || null; } catch { bcc = null; }
  }

  // ---- imágenes de referencias nuevas (carpeta imagenes/) y códigos USSD (ussd.json) ----
  const imagenes = [];
  fs.rmSync(path.join(OUT, 'imagenes'), { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'imagenes'), { recursive: true });
  if (fs.existsSync('imagenes')) {
    for (const f of fs.readdirSync('imagenes').sort()) {
      if (!/^[A-Za-z0-9_-]{2,20}\.(png|jpg|jpeg|webp)$/i.test(f)) continue;
      const datos = fs.readFileSync(path.join('imagenes', f));
      fs.writeFileSync(path.join(OUT, 'imagenes', f), datos);
      imagenes.push({ archivo: f, sha: crypto.createHash('sha1').update(datos).digest('hex').slice(0, 12) });
    }
  }
  const manifiesto = JSON.stringify({ imagenes });
  const leer = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const extrasCambiaron = leer(path.join(OUT, 'imagenes.json')) !== manifiesto || leer('ussd.json') !== leer(path.join(OUT, 'ussd.json'));
  fs.writeFileSync(path.join(OUT, 'imagenes.json'), manifiesto);
  if (leer('ussd.json')) fs.writeFileSync(path.join(OUT, 'ussd.json'), leer('ussd.json'));

  // ¿Cambió algo desde la última publicación? Si no cambió y la última fue hace menos de 30 minutos, no se publica
  // (así no se saturan las publicaciones de GitHub Pages cuando el proceso corre cada 5 minutos).
  const forzar = process.env.FORZAR === '1' || process.env.FORZAR === 'true';
  let publicar = true;
  try {
    const previo = JSON.parse(fs.readFileSync(path.join(OUT, 'tasas.json'), 'utf8'));
    const mismos = Object.keys(tasas).length === Object.keys(previo.tasas || {}).length &&
      Object.keys(tasas).every((c) => previo.tasas[c] && previo.tasas[c].valor === tasas[c].valor);
    const minutos = (ahora - Date.parse(previo.servidor && previo.servidor.actualizado_utc)) / 60000;
    if (!forzar && !extrasCambiaron && mismos && Number.isFinite(minutos) && minutos < 30) publicar = false;
  } catch { /* primera vez: se publica */ }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `publicar=${publicar}\n`);
  if (!publicar) { console.log('Sin cambios en las tasas: no se publica.'); return; }

  const salida = {
    ok: true,
    fuente: 'El Toque',
    version_api: 'v2',
    tasas,
    bcc,
    servidor: { hora_cuba: horaCuba(ahora), fecha_cuba: hoy, actualizado_utc: new Date(ahora).toISOString() },
    snapshot,
    desactualizado: false,
  };
  fs.writeFileSync(histPath, JSON.stringify(hist));
  fs.writeFileSync(path.join(OUT, 'tasas.json'), JSON.stringify(salida));

  // ---- archivos de apoyo ----
  const avisos = path.join(OUT, 'avisos.json');
  if (!fs.existsSync(avisos)) fs.writeFileSync(avisos, JSON.stringify({ ultimo_id: 0, avisos: [] }, null, 2));
  fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
  fs.writeFileSync(path.join(OUT, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>Mi EconomIA · datos</title><p>Datos de Mi EconomIA: <a href="tasas.json">tasas.json</a> · <a href="avisos.json">avisos.json</a></p>\n');
  console.log(`Tasas publicadas: ${Object.keys(tasas).join(', ')} (hora Cuba ${salida.servidor.hora_cuba})`);
}

main().catch((e) => { console.error('Error:', e.message); process.exit(1); });
