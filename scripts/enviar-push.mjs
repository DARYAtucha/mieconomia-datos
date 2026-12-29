// Envía por Firebase (FCM) el último aviso publicado a todos los suscritos al tema.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const OUT = process.argv[2] || 'datos-out';
const TEMA = (process.env.FCM_TEMA || 'todos').trim();
const secreto = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();

if (!secreto) {
  console.log('::warning::Falta el secreto FIREBASE_SERVICE_ACCOUNT: el aviso se publicó, pero no se envió por Firebase.');
  process.exit(0);
}

let cuenta;
try { cuenta = JSON.parse(secreto); } catch {
  console.error('FIREBASE_SERVICE_ACCOUNT no es un JSON válido. Pega el archivo completo.');
  process.exit(1);
}
if (!cuenta.client_email || !cuenta.private_key || !cuenta.project_id) {
  console.error('Ese JSON no es la clave de cuenta de servicio (¿es google-services.json?).');
  process.exit(1);
}

const aviso = JSON.parse(fs.readFileSync(path.join(OUT, 'avisos.json'), 'utf8')).avisos.at(-1);

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ahora = Math.floor(Date.now() / 1000);
const base = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
  iss: cuenta.client_email,
  scope: 'https://www.googleapis.com/auth/firebase.messaging',
  aud: 'https://oauth2.googleapis.com/token',
  iat: ahora,
  exp: ahora + 3600,
})}`;
const firma = crypto.sign('RSA-SHA256', Buffer.from(base), cuenta.private_key).toString('base64url');

const rToken = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  body: new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${base}.${firma}`,
  }),
});
if (!rToken.ok) {
  console.error(`Google rechazó la clave (${rToken.status}): ${await rToken.text()}`);
  process.exit(1);
}
const { access_token } = await rToken.json();

// FCM admite como máximo 28 días de vigencia
const ttl = Math.max(60, Math.min(2419200, Math.floor((aviso.vence - Date.now()) / 1000)));

const r = await fetch(`https://fcm.googleapis.com/v1/projects/${cuenta.project_id}/messages:send`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    message: {
      topic: TEMA,
      notification: { title: aviso.titulo, body: aviso.texto },
      data: { aviso_id: String(aviso.id), titulo: aviso.titulo, texto: aviso.texto },
      android: { priority: 'HIGH', ttl: `${ttl}s`, notification: { tag: `aviso-${aviso.id}` } },
    },
  }),
});
if (!r.ok) {
  console.error(`Firebase rechazó el envío (${r.status}): ${await r.text()}`);
  process.exit(1);
}
console.log(`Aviso #${aviso.id} enviado por Firebase al tema "${TEMA}".`);
