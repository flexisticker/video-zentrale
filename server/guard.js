// Schutz am Eingang (1.39.0): rohe Adresse prüfen, echte Absender-IP hinter NPM, Login-Bremse (dauerhaft gespeichert)
import net from 'node:net';
import crypto from 'node:crypto';
import { db, save, saveNow } from './store.js';

// ---------- Rohe Adresse ----------
// nginx (NPM) entscheidet nach der rohen Adresse, Node (WHATWG-URL) macht aus „\“ ein „/“ und löst „..“ auf.
// `/info\..\api\session` passte so in NPM auf die öffentliche Location /info, Node sah aber /api/session.
// Deshalb: alles, was zwei Leser verschieden verstehen könnten, wird vor jedem Routing abgelehnt.
export function badRawPath(rawUrl) {
  const raw = String(rawUrl || '');
  if (!raw.startsWith('/')) return true;                      // absolute-form (http://…) oder leer
  const p = raw.split('?')[0];
  if (/[\x00-\x20\x7f\\]/.test(p)) return true;              // Steuerzeichen, Leerzeichen, Backslash
  if (/%(5c|2e|2f|00)/i.test(p)) return true;                 // kodierter Backslash, Punkt, Schrägstrich, NUL
  if (p.includes('//')) return true;
  if (/\/\.\.?(\/|$)/.test(p)) return true;                   // /../ /./ und am Ende /.. /.
  return false;
}
export const rawPathOf = (rawUrl) => String(rawUrl || '').split('?')[0];

// ---------- Vertraute Proxys ----------
// TRUST_PROXY: leer/„private“ = private Adressen (Standard), „none“ = keinem vertrauen,
// sonst Liste aus IPs/CIDR, z. B. „192.168.1.111“ (NPM) oder „192.168.1.111,10.0.0.0/8“.
const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];
let trustCache = null;
function trustList() {
  const env = String(process.env.TRUST_PROXY ?? '').trim().toLowerCase();
  const key = env;
  if (trustCache?.key === key) return trustCache.list;
  const list = new net.BlockList();
  const entries = !env || env === 'private' ? PRIVATE : env === 'none' ? [] : env.split(/[\s,;]+/).filter(Boolean).flatMap((x) => x === 'private' ? PRIVATE : [x]);
  for (const e of entries) {
    const [addr, bits] = e.split('/');
    const type = net.isIPv6(addr) ? 'ipv6' : net.isIPv4(addr) ? 'ipv4' : null;
    if (!type) { console.error('[sicherheit] TRUST_PROXY: unbekannter Eintrag', e); continue; }
    if (bits != null) list.addSubnet(addr, Number(bits), type); else list.addAddress(addr, type);
  }
  trustCache = { key, list };
  return list;
}
export const normIp = (ip) => {
  let s = String(ip || '').trim();
  if (s.startsWith('[')) s = s.slice(1, s.indexOf(']'));
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.split(':')[0];
  if (s.toLowerCase().startsWith('::ffff:') && net.isIPv4(s.slice(7))) s = s.slice(7);
  return s;
};
export function trusted(ip) {
  const s = normIp(ip);
  const type = net.isIPv6(s) ? 'ipv6' : net.isIPv4(s) ? 'ipv4' : null;
  return !!type && trustList().check(s, type);
}

// Absender-IP: X-Forwarded-For/X-Real-IP nur von vertrauten Proxys, dann die letzte nicht vertraute Adresse der Kette
export function clientIp(req) {
  const sock = normIp(req.socket?.remoteAddress);
  if (!trusted(sock)) return sock;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(normIp).filter((x) => net.isIP(x));
  if (xff.length) {
    for (let i = xff.length - 1; i >= 0; i--) if (!trusted(xff[i])) return xff[i];
    return xff[xff.length - 1];   // alle vertraut (Gerät im Heimnetz über NPM): die von NPM angehängte Adresse
  }
  const real = normIp(req.headers['x-real-ip']);
  return net.isIP(real) ? real : sock;
}

export function isHttps(req) {
  if (req.socket?.encrypted) return true;
  if (!trusted(req.socket?.remoteAddress)) return false;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

// ---------- Login-Bremse ----------
// Je IP: 5 Fehlversuche → 15 Min. Sperre, jede weitere Runde doppelt so lang (max. 24 Std.), Erfolg setzt zurück.
// Global: höchstens GLOBAL_MAX Fehlversuche je Stunde aus allen Adressen. Ist das erreicht, dürfen nur noch Adressen,
// von denen schon einmal erfolgreich angemeldet wurde, weiter versuchen – der Besitzer wird so nie dauerhaft ausgesperrt.
const PER_IP = 5, BASE_LOCK = 15 * 60e3, MAX_LOCK = 24 * 3600e3, GLOBAL_MAX = Number(process.env.LOGIN_GLOBAL_MAX || 30), HOUR = 3600e3;
export const LOCK_MSG = 'Zu viele Fehlversuche – bitte später noch einmal versuchen.';

function state() {
  const d = db();
  if (!d.authFails || typeof d.authFails !== 'object') d.authFails = {};
  const a = d.authFails;
  if (!a.ips || typeof a.ips !== 'object') a.ips = {};
  if (!Array.isArray(a.global)) a.global = [];
  if (!a.known || typeof a.known !== 'object') a.known = {};
  const now = Date.now();
  a.global = a.global.filter((t) => now - t < HOUR);
  for (const [ip, e] of Object.entries(a.ips)) if (now - (e.last || 0) > 7 * 864e5 && (e.until || 0) < now) delete a.ips[ip];
  for (const [ip, t] of Object.entries(a.known)) if (now - t > 180 * 864e5) delete a.known[ip];
  return a;
}
const ipKey = (ip) => crypto.createHash('sha256').update('vz-ip:' + normIp(ip)).digest('hex').slice(0, 24); // keine IPs im Klartext speichern

// → null (darf versuchen) oder { wait } in Sekunden
export function locked(ip) {
  const a = state(), k = ipKey(ip), now = Date.now();
  const e = a.ips[k];
  if (e?.until > now) return { wait: Math.ceil((e.until - now) / 1000), why: 'ip' };
  if (a.global.length >= GLOBAL_MAX && !a.known[k]) return { wait: Math.ceil((a.global[0] + HOUR - now) / 1000), why: 'global' };
  return null;
}
export function fail(ip, what = 'login') {
  const a = state(), k = ipKey(ip), now = Date.now();
  const e = a.ips[k] || (a.ips[k] = { n: 0, rounds: 0 });
  e.n++; e.last = now;
  if (e.n >= PER_IP) { e.until = now + Math.min(MAX_LOCK, BASE_LOCK * 2 ** (e.rounds || 0)); e.rounds = (e.rounds || 0) + 1; e.n = 0; }
  a.global.push(now);
  if (a.global.length > GLOBAL_MAX * 4) a.global = a.global.slice(-GLOBAL_MAX * 4);
  console.warn(`[sicherheit] Fehlversuch (${what}) von ${normIp(ip)}${e.until > now ? ' – gesperrt bis ' + new Date(e.until).toISOString() : ''}`);
  saveNow();
}
export function success(ip) {
  const a = state(), k = ipKey(ip);
  delete a.ips[k];
  a.known[k] = Date.now();
  const keys = Object.keys(a.known);
  if (keys.length > 20) for (const x of keys.sort((p, q) => a.known[p] - a.known[q]).slice(0, keys.length - 20)) delete a.known[x];
  save();
}

// zeitkonstanter Vergleich zweier Hex-Hashes
export function sameHex(a, b) {
  const x = Buffer.from(String(a || ''), 'hex'), y = Buffer.from(String(b || ''), 'hex');
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}
