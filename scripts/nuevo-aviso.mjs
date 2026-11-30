// Añade un aviso a avisos.json. La app lo mostrará como notificación (revisa cada 15 minutos).
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'datos-out';
const titulo = (process.env.TITULO || 'Mi EconomIA').trim() || 'Mi EconomIA';
const texto = (process.env.TEXTO || '').trim();
const horas = Math.max(1, Math.min(720, Number(process.env.VENCE_HORAS) || 72));

if (!texto) {
  console.error('El texto del aviso no puede estar vacío.');
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });
const archivo = path.join(OUT, 'avisos.json');
let data = { ultimo_id: 0, avisos: [] };
try { data = JSON.parse(fs.readFileSync(archivo, 'utf8')); } catch { /* primer aviso */ }

const ahora = Date.now();
const vigentes = (Array.isArray(data.avisos) ? data.avisos : []).filter((a) => !a.vence || a.vence > ahora);
const id = Math.max(Number(data.ultimo_id) || 0, ...vigentes.map((a) => Number(a.id) || 0)) + 1;
vigentes.push({ id, titulo: titulo.slice(0, 60), texto: texto.slice(0, 400), fecha: ahora, vence: ahora + horas * 3600e3 });

data = { ultimo_id: id, actualizado: new Date(ahora).toISOString(), avisos: vigentes.slice(-20) };
fs.writeFileSync(archivo, JSON.stringify(data, null, 2));
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
console.log(`Aviso #${id} publicado: ${titulo}`);
