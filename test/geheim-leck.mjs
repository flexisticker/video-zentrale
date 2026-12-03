// Prüfung (Checkliste Punkt 21): Gelangt ein geheimer Schlüssel in den Browser?
// Die Zentrale hat keinen Build-Schritt (public/ wird so ausgeliefert, wie es im Repo liegt). Geheimnisse können
// also nur über zwei Wege beim Browser landen: als Text in einer ausgelieferten Datei oder in einer API-Antwort.
// Der Test startet den Server mit einem frischen Datenordner, schreibt in JEDES geheime Feld einen Lockvogel
// („LECK-…“), ruft alle GET-Routen und alle Dateien aus public/ ab und schlägt fehl, wenn ein Lockvogel auftaucht.
// Aufruf: node test/geheim-leck.mjs   (Port über LEAK_PORT, Standard 9391)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.LEAK_PORT || 9391);
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-leck-'));
const DATA = path.join(tmp, 'data'), VIDEOS = path.join(tmp, 'videos');
fs.mkdirSync(DATA); fs.mkdirSync(VIDEOS);

// Felder, die nie an den Browser gehen dürfen. Absichtlich ausgenommen: helper.token – den zeigt die Einstellungsseite
// dem angemeldeten Besitzer, damit er den Rechenhelfer einrichten kann (steckt auch im Helfer-ZIP).
const SECRET = /(key|secret|token|password|passwort|hash|salt|cookie|credential|bearer)$/i;
const ALLOWED = new Set(['helper.token']);
const PUBLIC_KEYS = /^(clientId|clientKey|redirectUri)$/;   // öffentliche App-IDs, keine Geheimnisse

let server = null, log = '';
function start() {
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, VIDEO_DIR: VIDEOS, TRUST_PROXY: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
}
async function stop() {
  if (!server) return;
  const s = server; server = null;
  s.kill('SIGTERM');
  await new Promise((r) => { s.once('exit', r); setTimeout(r, 3000); });
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(BASE + '/api/session'); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server startet nicht:\n' + log.slice(-2000));
}

// Lockvögel in alle geheimen Felder setzen (auch in Kanälen, Anbietern usw.)
const canaries = new Map();   // Wert -> Pfad
let n = 0;
function plant(obj, at = '') {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    const p = at ? `${at}.${k}` : k;
    if (p === 'sessions' || p === 'authFails' || p === 'auth') continue;   // für die Anmeldung nötig
    if (v && typeof v === 'object') { plant(v, p); continue; }
    if (SECRET.test(k) && !PUBLIC_KEYS.test(k) && !ALLOWED.has(p) && (typeof v === 'string' || v == null)) {
      const c = `LECK-${(++n).toString().padStart(3, '0')}-${Math.random().toString(36).slice(2, 10)}`;
      obj[k] = c; canaries.set(c, p);
    }
  }
}
function setDeep(obj, p, val) {
  const parts = p.split('.'); let o = obj;
  for (const x of parts.slice(0, -1)) { o[x] ??= {}; o = o[x]; }
  if (o[parts.at(-1)] == null || o[parts.at(-1)] === '') o[parts.at(-1)] = val;
}

let fail = 0;
try {
  // 1. Erststart: Datenbank anlegen + Passwort setzen
  start(); await waitUp();
  const pw = 'leck-test-' + Math.random().toString(36).slice(2);
  let r = await fetch(BASE + '/api/setup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-zentrale': '1' }, body: JSON.stringify({ password: pw }) });
  if (!r.ok) throw new Error('Setup fehlgeschlagen: ' + r.status + ' ' + await r.text());
  await new Promise((r) => setTimeout(r, 400));
  await stop();

  // 2. Geheime Felder befüllen (auch solche, die ein frischer Speicher noch nicht hat)
  const file = path.join(DATA, 'zentrale.json');
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const p of ['ai.apiKey', 'fal.key', 'credits.falReadKey', 'youtube.clientSecret', 'tiktok.clientSecret', 'twitch.clientSecret',
    'twitch.refreshToken', 'cloud.providers.fal.key', 'cloud.providers.google.key', 'cloud.providers.deepseek.key', 'cloud.providers.custom.key']) setDeep(d, p, 'x');
  for (const pr of d.profiles || []) {
    pr.youtube = { ...(pr.youtube || {}), refreshToken: 'x', accessToken: 'x' };
    pr.tiktok = { ...(pr.tiktok || {}), refreshToken: 'x', accessToken: 'x' };
  }
  plant(d);
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  if (canaries.size < 10) throw new Error('Zu wenige Lockvögel gesetzt (' + canaries.size + ') – Speicheraufbau geändert?');

  // 3. Neu starten, anmelden
  start(); await waitUp();
  r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-zentrale': '1' }, body: JSON.stringify({ password: pw }) });
  if (!r.ok) throw new Error('Anmeldung fehlgeschlagen: ' + r.status);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];

  // 4. Alle GET-Routen ohne Platzhalter aus index.js + alle Dateien aus public/
  const src = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
  const routes = new Set([...src.matchAll(/p === '(\/api\/[^']+)' && m === 'GET'/g)].map((x) => x[1]));
  for (const x of ['/api/session', '/api/settings', '/api/profiles', '/api/helper-download?origin=http://localhost']) routes.add(x);
  const skip = new Set(['/api/helper/next', '/api/narr/preview', '/api/version/check']);   // Long-Poll / kostenpflichtig / extern
  const pub = [];
  (function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name), rel + e.name + '/');
      else pub.push('/' + rel + e.name);
    }
  })(path.join(ROOT, 'public'), '');
  const urls = [...[...routes].filter((u) => !skip.has(u.split('?')[0])), ...pub, '/', '/info', '/info/datenschutz', '/info/nutzungsbedingungen'];

  const found = [];
  let checked = 0;
  for (const u of urls) {
    for (const withLogin of [true, false]) {
      let body;
      try {
        const res = await fetch(BASE + u, { headers: withLogin ? { cookie } : {}, signal: AbortSignal.timeout(15000) });
        body = Buffer.from(await res.arrayBuffer()).toString('latin1');   // auch ZIP/Binär durchsuchen (gespeicherte Einträge)
      } catch (e) { continue; }
      checked++;
      for (const [c, p] of canaries) if (body.includes(c)) found.push(`${u}${withLogin ? '' : ' (ohne Anmeldung!)'} → ${p}`);
    }
  }
  console.log(`Geprüft: ${checked} Antworten (${urls.length} Adressen), ${canaries.size} geheime Felder.`);
  if (found.length) { fail = 1; console.error('LECK – geheime Werte in Antworten an den Browser:\n  ' + [...new Set(found)].join('\n  ')); }
  else console.log('OK – kein geheimer Wert erreicht den Browser.');
} catch (e) {
  fail = 1; console.error('Fehler: ' + e.message);
} finally {
  await stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(fail);
