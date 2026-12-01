// Consulta las tasas de El Toque y publica tasas.json (mismo formato que tu API de Cloudflare).
// Mantiene un historial diario para calcular la variación contra ayer y la gráfica de tendencia.
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'datos-out';
const TOKEN = (process.env.ELTOQUE_TOKEN || '').trim();
const DIAS = 7;            // días de la gráfica de tendencia
const GUARDAR_DIAS = 40;   // días que se conservan en el historial
const API = 'https://tasas.eltoque.com/v1/trmi';
const CUBA_UTC = -4;       // hora fija de Cuba (UTC-4): no depende del cambio de horario del servidor ni del teléfono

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

// Pide a El Toque las tasas de un día (hora de Cuba). Devuelve null si ese día no hay datos.
async function pedirDia(fecha) {
  const url = `${API}?date_from=${encodeURIComponent(fecha + ' 00:00:01')}&date_to=${encodeURIComponent(fecha + ' 23:59:01')}`;
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const r = await fetch(url, { headers: { accept: '*/*', Authorization: `Bearer ${TOKEN}` } });
      if (r.status === 429) throw new Error('429: límite de peticiones de El Toque');
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      return j && j.tasas && Object.keys(j.tasas).length ? j : null;
    } catch (e) {
      if (intento === 3) throw e;
      await sleep(1500 * intento);
    }
  }
  return null;
}

async function main() {
  const ahora = Date.now();
  const hoy = fechaCuba(ahora);

  let fechaDatos = hoy;
  let actual = await pedirDia(hoy);
  if (!actual) {               // temprano en la mañana puede no haber tasas del día todavía
    fechaDatos = restarDias(hoy, 1);
    actual = await pedirDia(fechaDatos);
  }
  if (!actual) throw new Error('El Toque no devolvió tasas');

  // ---- historial diario ----
  const histPath = path.join(OUT, 'historial.json');
  let hist = {};
  try { hist = JSON.parse(fs.readFileSync(histPath, 'utf8')); } catch { hist = {}; }
  hist.valores = hist.valores || {};
  hist.sin_datos = hist.sin_datos || {};
  const guardar = (code, fecha, v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return;
    (hist.valores[code] = hist.valores[code] || {})[fecha] = n;
  };
  for (const [code, v] of Object.entries(actual.tasas)) guardar(code, fechaDatos, v);

  // completa los días que faltan (la primera vez, o si hubo un hueco); máximo 6 peticiones por ejecución
  let pedidos = 0;
  for (let k = 1; k < DIAS && pedidos < 6; k++) {
    const f = restarDias(hoy, k);
    if (hist.sin_datos[f]) continue;
    const falta = Object.keys(actual.tasas).some((c) => !(hist.valores[c] && hist.valores[c][f]));
    if (!falta) continue;
    pedidos++;
    try {
      const j = await pedirDia(f);
      if (j) { for (const [code, v] of Object.entries(j.tasas)) guardar(code, f, v); }
      else hist.sin_datos[f] = true;
    } catch (e) {
      console.warn(`No se pudo completar ${f}: ${e.message}`);
    }
    await sleep(800);
  }

  // limpia lo viejo
  const limite = restarDias(hoy, GUARDAR_DIAS);
  for (const code of Object.keys(hist.valores)) {
    for (const f of Object.keys(hist.valores[code])) if (f < limite) delete hist.valores[code][f];
  }
  for (const f of Object.keys(hist.sin_datos)) if (f < limite) delete hist.sin_datos[f];

  // ---- tasas.json ----
  const tasas = {};
  for (const [code, v] of Object.entries(actual.tasas)) {
    const valor = Number(v);
    if (!(valor > 0)) continue;
    const fechas = Object.keys(hist.valores[code] || {}).sort().slice(-DIAS);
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
    };
  }

  // antigüedad de los datos de El Toque (si traen su propia hora)
  let desactualizado = false;
  let snapshot = null;
  const { hour, minutes, seconds } = actual;
  if ([hour, minutes, seconds].every((x) => Number.isFinite(Number(x)))) {
    snapshot = { fecha: actual.date || fechaDatos, hora: `${pad(hour)}:${pad(minutes)}:${pad(seconds)}` };
    const [y, m, d] = String(snapshot.fecha).slice(0, 10).split('-').map(Number);
    if (y && m && d) {
      const instante = Date.UTC(y, m - 1, d, Number(hour), Number(minutes), Number(seconds)) - CUBA_UTC * 3600e3;
      desactualizado = ahora - instante > 18 * 3600e3;
    }
  }

  // ¿Cambió algo desde la última publicación? Si no cambió y la última fue hace menos de 30 minutos, no se publica
  // (así no se saturan las publicaciones de GitHub Pages cuando el proceso corre cada 5 minutos).
  const forzar = process.env.FORZAR === '1' || process.env.FORZAR === 'true';
  let publicar = true;
  try {
    const previo = JSON.parse(fs.readFileSync(path.join(OUT, 'tasas.json'), 'utf8'));
    const mismos = Object.keys(tasas).length === Object.keys(previo.tasas || {}).length &&
      Object.keys(tasas).every((c) => previo.tasas[c] && previo.tasas[c].valor === tasas[c].valor);
    const minutos = (ahora - Date.parse(previo.servidor && previo.servidor.actualizado_utc)) / 60000;
    if (!forzar && mismos && Number.isFinite(minutos) && minutos < 30) publicar = false;
  } catch { /* primera vez: se publica */ }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `publicar=${publicar}\n`);
  if (!publicar) { console.log('Sin cambios en las tasas: no se publica.'); return; }

  const salida = {
    ok: true,
    fuente: 'El Toque',
    tasas,
    servidor: { hora_cuba: horaCuba(ahora), fecha_cuba: hoy, actualizado_utc: new Date(ahora).toISOString() },
    snapshot,
    desactualizado,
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
