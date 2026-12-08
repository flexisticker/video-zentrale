// Automatischer Schnitt: neue Rohaufnahmen aus "eingang" → Langfassung + Shorts in "geschnitten", Original → "rohvideos".
// Schritte: Lautstärke/Bildwechsel messen → Sprache erkennen (Whisper) → Highlights wählen (Claude, sonst lauteste Stellen)
// → schneiden (ffmpeg, niedrige Priorität). Alles läuft nacheinander, damit der Server nicht ausgelastet wird.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { db, save, saveNow, DATA_DIR } from './store.js';
import * as lib from './library.js';
import * as whisper from './whisper.js';
import * as ai from './ai.js';
import * as gpu from './gpu.js';
import * as music from './music.js';
import * as profiles from './profiles.js';
import { buildStyledAss, buildCalmAss, buildHookAss, buildFxAss, STYLES, HOOK_LOOKS } from './captions.js';
import * as fx from './cutfx.js';
import * as bounds from './bounds.js';
import * as sfx from './sfx.js';
import * as thumbs from './thumbs.js';
import * as layout from './layout.js';
import * as signals from './signals.js';
import * as vision from './vision.js';
import * as qc from './qc.js';
import * as twitch from './twitch.js';
import * as trailer from './trailer.js';
import * as analyse from './analyse.js';
import * as helper from './helper.js';
import * as facecam from './facecam.js';
import * as kd from './kdenlive.js';
import * as narr from './narrate.js';

// Schnitt wartet auf die PC-Analyse (Grafikkarte noch nicht freigegeben) → später erneut versuchen
class WaitForPc extends Error {}
function shouldWaitPc(v) {
  const h = db().helper;
  if (!h.enabled || h.analyse === false || h.waitPc === false || v.cut?.now || !helper.can('analyse')) return false;
  const since = Date.parse(v.cut?.waitSince || '') || Date.now();
  return Date.now() - since < (h.waitHours || 12) * 3600_000;
}
import { fileURLToPath } from 'node:url';

const FONTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fonts');

const TMP = path.join(DATA_DIR, 'tmp');
const cfg = () => db().cut;

export function status() {
  return { ...cfg(), whisper: whisper.status(), gpu: gpu.status(), running: running || runningLight ? { id: running || runningLight, light: runningLight || '' } : null, queued: queue.length,
    windowOpen: inWindow() };
}

export function configure(b) {
  const c = cfg();
  const num = (x, lo, hi) => Math.min(hi, Math.max(lo, Number(x)));
  if (typeof b.auto === 'boolean') c.auto = b.auto;
  if (typeof b.longVersion === 'boolean') c.longVersion = b.longVersion;
  if (typeof b.cutPauses === 'boolean') c.cutPauses = b.cutPauses;
  if (b.silenceDb != null && !isNaN(b.silenceDb)) c.silenceDb = num(b.silenceDb, -70, -20);
  if (b.minPause != null && !isNaN(b.minPause)) c.minPause = num(b.minPause, 5, 600);
  if (b.shorts != null && !isNaN(b.shorts)) c.shorts = Math.round(num(b.shorts, 0, 10));
  if (b.shortMin != null && !isNaN(b.shortMin)) c.shortMin = Math.round(num(b.shortMin, 10, 170));
  if (b.shortMax != null && !isNaN(b.shortMax)) c.shortMax = Math.round(num(b.shortMax, c.shortMin, 180));
  if (typeof b.moveRaw === 'boolean') c.moveRaw = b.moveRaw;
  if (['auto', 'off', '1', '2', '3', '4', '5', '6'].includes(String(b.voiceTrack))) c.voiceTrack = String(b.voiceTrack);
  if (typeof b.longCopy === 'boolean') c.longCopy = b.longCopy;
  if (typeof b.hookText === 'boolean') c.hookText = b.hookText;
  if (b.summary != null && !isNaN(b.summary)) c.summary = Math.round(num(b.summary, 0, 1800));
  if (b.window) {
    const t = (x) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x || '');
    if (typeof b.window.enabled === 'boolean') c.window.enabled = b.window.enabled;
    if (t(b.window.from)) c.window.from = b.window.from;
    if (t(b.window.to)) c.window.to = b.window.to;
  }
  if (typeof (b.whisper || {}).gpu === 'boolean') c.whisper.gpu = b.whisper.gpu;
  if (b.captions) {
    if (typeof b.captions.enabled === 'boolean') c.captions.enabled = b.captions.enabled;
    if (/^#[0-9a-f]{6}$/i.test(b.captions.color || '')) c.captions.color = b.captions.color;
  }
  if (b.linkedin) {
    if (['4:5', '1:1', '16:9'].includes(b.linkedin.format)) c.linkedin.format = b.linkedin.format;
    if (typeof b.linkedin.captions === 'boolean') c.linkedin.captions = b.linkedin.captions;
  }
  if (b.facecam) {
    const f = b.facecam, ok = (x) => typeof x === 'number' && x >= 0 && x <= 1;
    if (typeof f.enabled === 'boolean') c.facecam.enabled = f.enabled;
    if (typeof f.auto === 'boolean') c.facecam.auto = f.auto;
    if (ok(f.x) && ok(f.y) && ok(f.w) && ok(f.h) && f.x + f.w <= 1.001 && f.y + f.h <= 1.001) Object.assign(c.facecam, { x: f.x, y: f.y, w: f.w, h: f.h });
  }
  const w = b.whisper || {};
  if (typeof w.enabled === 'boolean') c.whisper.enabled = w.enabled;
  if (whisper.MODELS[w.model]) c.whisper.model = w.model;
  if (w.threads != null && !isNaN(w.threads)) c.whisper.threads = Math.round(num(w.threads, 1, 32));
  saveNow();
  autoQueue();
}

// ---------- Hilfen ----------
function ffmpeg(args, onLine) {
  return new Promise((resolve) => {
    let err = '', log = '', head = '';
    const p = spawn('nice', ['-n', '15', 'ffmpeg', '-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const feed = (d) => { const s = d.toString(); err = (err + s).slice(-6000); if (onLine) for (const l of s.split(/\r?\n/)) onLine(l); };
    // Fehlerausgabe getrennt sammeln (Anfang + Ende), damit die eigentliche Ursache nicht im Fortschritt untergeht
    const feedErr = (d) => { feed(d); const s = d.toString(); if (head.length < 4000) head += s; log = (log + s).slice(-16000); };
    p.stdout.on('data', feed); p.stderr.on('data', feedErr);
    p.on('error', (e) => resolve({ code: -1, err: e.message, log: e.message, args }));
    p.on('close', (code) => resolve({ code, err, log: head.length < 4000 || log.startsWith(head) ? log : head.slice(0, 4000) + '\n…\n' + log, args }));
  });
}
const lastError = (r) => {
  const lines = (r.log || r.err).trim().split('\n').filter((l) => !/^\s*(frame=|size=|out_time|progress=|speed=|bitrate=|total_size|dup_frames|drop_frames|stream_)/.test(l));
  // die eigentliche Ursache steht meist vor „Conversion failed“ / „Error while processing …“
  const cause = lines.filter((l) => !/Conversion failed|Error while processing the decoded data|Error while filtering|Terminating thread|Nothing was written/i.test(l)).slice(-2);
  return [...cause, ...lines.slice(-1)].filter((l, i, a) => a.indexOf(l) === i).join(' ').slice(0, 600);
};

// Fehlgeschlagenen ffmpeg-Aufruf vollständig festhalten: /data/logs/schnitt-fehler-<id>.txt + Container-Protokoll
let ffVersion = '';
function keepLog(v, what, r, graph = '') {
  try {
    if (!ffVersion) { try { ffVersion = String(execFileSync('ffmpeg', ['-version'])).split('\n')[0]; } catch { ffVersion = '?'; } }
    const dir = path.join(DATA_DIR, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `schnitt-fehler-${v.id}.txt`);
    const text = [`${new Date().toISOString()} ${what} – ${v.file || v.id}`, ffVersion, 'ffmpeg ' + (r.args || []).join(' '), '', '--- Filter ---', graph, '', '--- Ausgabe ---', r.log || r.err || ''].join('\n');
    fs.writeFileSync(file, text.slice(0, 200000));
    const tail = (r.log || r.err || '').trim().split('\n').filter((l) => !/^\s*(frame=|size=|out_time|progress=|speed=|bitrate=|total_size|dup_frames|drop_frames|stream_)/.test(l)).slice(-40).join('\n');
    console.error(`[schnitt] ${what} fehlgeschlagen (${ffVersion}) – ${v.id}, ganzes Protokoll: ${file}\n${tail}`);
  } catch (e) { console.error('[schnitt] Protokoll:', e.message); }
}

function progressFrom(total, cb) {
  return (l) => { const m = /out_time_(?:ms|us)=(\d+)/.exec(l); if (m && total > 0) cb(Math.min(100, Number(m[1]) / 1e6 / total * 100)); };
}

// Lautheit (LUFS, „momentary“) je Sekunde. track = Tonspur (0 = erste/Mischung, 1 = bei OBS-Mehrspur meist das Mikrofon)
async function loudness(file, duration, range = null, track = 0) {
  const per = new Map(), fine = [];
  const off = range ? range.from : 0;
  const seek = range ? ['-ss', range.from.toFixed(2), '-t', range.span.toFixed(2)] : [];
  // framelog=verbose schreibt die Werte nur bei Protokollstufe „verbose“ (alle 0,1 s)
  const r = await ffmpeg(['-nostats', '-loglevel', 'verbose', ...seek, '-i', file, '-map', `0:a:${track}`, '-vn', '-filter:a', 'ebur128=framelog=verbose', '-f', 'null', '-'], (l) => {
    const m = /\bt:\s*([\d.]+)\s+TARGET.*?\bM:\s*(-?[\d.]+|-inf)/.exec(l);
    if (!m) return;
    const t = Number(m[1]) + off, val = m[2] === '-inf' ? -70 : Math.max(-70, Number(m[2]));
    const sec = Math.floor(t);
    const a = per.get(sec) || [0, 0]; a[0] += val; a[1]++; per.set(sec, a);
    fine[Math.floor(t * 10)] = val;   // Zehntelsekunden (für Tempo-Schnitte)
  });
  const n = Math.max(1, Math.ceil(duration || 0));
  const out = new Array(n).fill(-70);
  for (const [s, [sum, c]] of per) if (s < n) out[s] = sum / c;
  for (let i = 0; i < fine.length; i++) if (fine[i] === undefined) fine[i] = -70;
  return { values: out, fine, hasAudio: r.code === 0 && per.size > 0 };
}

// Bildwechsel (nur Keyframes ansehen → schnell).
async function sceneChanges(file) {
  const times = [];
  await ffmpeg(['-nostats', '-skip_frame', 'nokey', '-i', file, '-map', '0:v:0', '-an', '-vf', "scale=160:-2,select='gt(scene,0.3)',showinfo", '-f', 'null', '-'], (l) => {
    const m = /pts_time:([\d.]+)/.exec(l);
    if (m) times.push(Number(m[1]));
  });
  return times;
}

const percentile = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? -70; };

// Ruhige Abschnitte (Menü, Pause, Laden) → zu entfernende Bereiche [a, b].
function pauses(loud, c) {
  const out = []; let start = -1;
  for (let i = 0; i <= loud.length; i++) {
    const quiet = i < loud.length && loud[i] < c.silenceDb;
    if (quiet && start < 0) start = i;
    if (!quiet && start >= 0) { if (i - start >= c.minPause) out.push([start + 2, i - 2]); start = -1; }
  }
  return out.filter(([a, b]) => b - a >= 3);
}

function keepRanges(duration, cut) {
  const keep = []; let pos = 0;
  for (const [a, b] of cut) { if (a > pos) keep.push([pos, a]); pos = b; }
  if (pos < duration) keep.push([pos, duration]);
  return keep.filter(([a, b]) => b - a > 0.5);
}

// Kandidaten für Shorts: Fenster mit hoher Aktivität (laut + Bildwechsel), sich nicht überlappend.
function candidates(loud, scenes, duration, cut, len, max = 12) {
  if (duration < len + 5) return duration >= 10 ? [{ start: 0, end: duration, score: 0, peak: Math.max(...loud) }] : [];
  const med = percentile(loud, 0.5), hi = percentile(loud, 0.95);
  const spread = Math.max(3, hi - med);
  const score = loud.map((v) => Math.max(-1, Math.min(2, (v - med) / spread)));
  for (const t of scenes) { const i = Math.floor(t); if (i < score.length) score[i] += 0.6; }
  for (const [a, b] of cut) for (let i = Math.floor(a); i < Math.min(b, score.length); i++) score[i] = -2;
  const win = [];
  let sum = score.slice(0, len).reduce((x, y) => x + y, 0);
  for (let s = 0; s + len <= score.length; s++) {
    if (s > 0) sum += score[s + len - 1] - score[s - 1];
    win.push({ start: s, sum });
  }
  win.sort((a, b) => b.sum - a.sum);
  const picked = [];
  for (const w of win) {
    if (picked.length >= max) break;
    if (picked.some((p) => Math.abs(p.start - w.start) < len)) continue;
    picked.push(w);
  }
  return picked.map((w) => ({ start: w.start, end: w.start + len, score: Math.round(w.sum * 10) / 10,
    peak: Math.round(Math.max(...loud.slice(w.start, w.start + len)) * 10) / 10,
    scenes: scenes.filter((t) => t >= w.start && t < w.start + len).length }));
}

function concatList(file, ranges) {
  const q = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  return ranges.map(([a, b]) => `file ${q(file)}\ninpoint ${a.toFixed(3)}\noutpoint ${b.toFixed(3)}`).join('\n') + '\n';
}

const LOUDNORM = 'loudnorm=I=-14:TP=-1.5:LRA=11';

// Hat die fertige Datei ein Bild und eine echte Länge? (Schutz: nie eine leere Ausgabe über ein fertiges Video legen)
function probeVideoLen(file) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=codec_type', '-of', 'default=nw=1', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(0));
    p.on('close', () => resolve(/codec_type=video/.test(out) ? Number((/duration=([\d.]+)/.exec(out) || [])[1]) || 0 : 0));
  });
}
// Bildrate der Quelle (für gleichmäßige Ausgabe); OBS nimmt oft mit variabler Rate auf
function probeFps(file) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate,r_frame_rate', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(30));
    p.on('close', () => {
      const rates = out.trim().split(/[\s,]+/).map((x) => { const [a, b] = x.split('/').map(Number); return b ? a / b : a; }).filter((x) => x > 1 && x < 241);
      const f = rates[0] || 30;
      const std = [24, 25, 30, 48, 50, 60].reduce((best, x) => (Math.abs(x - f) < Math.abs(best - f) ? x : best), 30);
      resolve(Math.min(60, Math.abs(std - f) < 1.5 ? std : Math.round(f)));
    });
  });
}

// ---------- Quelle mit wechselndem Format (z. B. Twitch-VOD: Auflösung/Tonformat ändert sich mitten im Stream) ----------
// ffmpeg (Debian-Version im Container) kann einen verketteten Filter-Graphen dann nicht neu aufbauen:
// „Error reinitializing filters! Failed to inject frame into filter network: Invalid argument“.
// Ausweg: Quelle einmal auf feste Werte bringen (gleiche Größe, 48 kHz Stereo, alle Tonspuren) und den Schnitt damit wiederholen.
const UNSTABLE = /reinitializing filters|inject frame into filter|frame properties on the fly|Input stream #\d+:\d+ frame changed/i;
const stableBusy = new Map();

function probeSize(file) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', () => { const [w, h] = out.trim().split(',').map(Number); resolve(w > 0 && h > 0 ? { w, h } : null); });
  });
}

async function stableSource(v, file, onP) {
  const out = path.join(TMP, `${v.id}-quelle.mkv`);
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(file).mtimeMs) return out;
  if (stableBusy.has(out)) return stableBusy.get(out);
  const job = (async () => {
    fs.mkdirSync(TMP, { recursive: true });
    // alte Zwischendateien (> 12 Std.) wegräumen – die sind groß
    for (const f of fs.readdirSync(TMP)) if (f.endsWith('-quelle.mkv')) { try { const st = fs.statSync(path.join(TMP, f)); if (Date.now() - st.mtimeMs > 12 * 3600e3) fs.rmSync(path.join(TMP, f), { force: true }); } catch { /* egal */ } }
    const size = (v.width && v.height ? { w: v.width, h: v.height } : await probeSize(file)) || { w: 1920, h: 1080 };
    const W = Math.round(size.w / 2) * 2, H = Math.round(size.h / 2) * 2;
    const total = Number(v.duration) || 0;
    const part = out + '.part.mkv';
    const r = await gpu.encodeWithFallback((venc) => ffmpeg(['-i', file, '-map', '0:v:0', '-map', '0:a?',
      '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:-1:-1,setsar=1,format=yuv420p`,
      '-af', 'aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo', '-c:a', 'flac', ...venc,
      '-progress', 'pipe:1', '-y', part], progressFrom(total, (p) => onP && onP(p))), { hq: true });
    if (r.code !== 0) { fs.rmSync(part, { force: true }); keepLog(v, 'Quelle vereinheitlichen', r); throw new Error('Quelle vereinheitlichen: ' + lastError(r)); }
    fs.renameSync(part, out);
    console.log(`[schnitt] ${v.id}: Quelle hatte wechselndes Format – vereinheitlicht (${W}×${H}, 48 kHz)`);
    return out;
  })();
  stableBusy.set(out, job);
  try { return await job; } finally { stableBusy.delete(out); }
}

// Rendern; scheitert ffmpeg am wechselnden Format, einmal mit der vereinheitlichten Quelle wiederholen (und es sich merken)
async function withStableSource(v, file, onP, run) {
  if (v.unstableSource && !file.endsWith('-quelle.mkv')) {
    try { file = await stableSource(v, file, onP); } catch (e) { console.warn('[schnitt]', e.message); }
  }
  try { return await run(file); }
  catch (e) {
    if (!UNSTABLE.test(e.message) || file.endsWith('-quelle.mkv')) throw e;
    v.unstableSource = true; save();
    return run(await stableSource(v, file, onP));
  }
}
const renderLong = (v, file, keep, hasAudio, out, onP, ...rest) => renderLongRaw(v, file, keep, hasAudio, out, onP, ...rest);
const renderShort = (v, file, s, hasAudio, out, onP, ...rest) => withStableSource(v, file, onP, (f) => renderShortRaw(v, f, s, hasAudio, out, onP, ...rest));
const renderSummary = (v, file, reel, hasAudio, out, onP, ...rest) => withStableSource(v, file, onP, (f) => renderSummaryRaw(v, f, reel, hasAudio, out, onP, ...rest));

// teaser = { at, len, text }: Höhepunkt vorweg (aus der Überarbeitung), danach die Langfassung
async function renderLongRaw(v, file, keep, hasAudio, out, onP, track, teaser = null, forceCopy = false) {
  const main = keep.reduce((s, [a, b]) => s + b - a, 0);
  const total = main + (teaser ? teaser.len : 0);
  const mInput = track ? ['-stream_loop', '-1', '-i', track.file] : [];
  const whole = keep.length === 1 && keep[0][0] === 0;
  // Schnell ohne Neukodieren nur, wenn nichts geschnitten wird oder ausdrücklich gewünscht (setzt an Keyframes an → kann ruckeln)
  if (!teaser && !v.mirror && (whole || cfg().longCopy || forceCopy)) {
    const audio = track ? ['-filter_complex', music.mixGraph({ hasVoice: hasAudio, dur: total, track }), '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-t', total.toFixed(2)]
      : hasAudio ? ['-map', '0:a:0', '-af', LOUDNORM, '-c:a', 'aac', '-b:a', '192k'] : [];
    let args;
    if (whole) args = ['-i', file, ...mInput, '-map', '0:v:0', ...audio, '-c:v', 'copy'];
    else {
      const list = path.join(TMP, v.id + '-schnitt.txt');
      fs.writeFileSync(list, concatList(file, keep));
      args = ['-f', 'concat', '-safe', '0', '-i', list, ...mInput, '-map', '0:v:0', ...audio, '-c:v', 'copy'];
    }
    const r = await ffmpeg([...args, '-movflags', '+faststart', '-progress', 'pipe:1', '-y', out], progressFrom(total, onP));
    fs.rmSync(path.join(TMP, v.id + '-schnitt.txt'), { force: true });
    if (r.code !== 0) { keepLog(v, 'Langfassung (einfach)', r); throw new Error('Langfassung: ' + lastError(r)); }
    return forceCopy ? 'copy' : 'ok';
  }
  // Bildgenau und flüssig: gleichmäßige Bildrate, behaltene Abschnitte auswählen, Zeitstempel neu, Grafikkarte wenn möglich
  const fps = await probeFps(file);
  const expr = keep.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join('+');
  let g = `[0:v]${v.mirror ? 'hflip,' : ''}fps=${fps},select='${expr}',setpts=N/(${fps}*TB)` + (teaser ? ',setsar=1[mv]' : '[v]');
  if (hasAudio) g += `;[0:a:0]aselect='${expr}',asetpts=N/SR/TB` + (teaser ? ',aformat=sample_rates=48000:channel_layouts=stereo[ma]' : '[va]');
  const tInput = [];
  if (teaser) {
    // Teaser als eigene Eingabe (gleiche Datei, nur die paar Sekunden) → vor die Langfassung setzen
    const ti = track ? 2 : 1;
    tInput.push('-ss', teaser.at.toFixed(3), '-t', teaser.len.toFixed(3), '-i', file);
    g += `;[${ti}:v]${v.mirror ? 'hflip,' : ''}fps=${fps},setpts=PTS-STARTPTS,setsar=1[tv]`;
    if (hasAudio) g += `;[${ti}:a:0]asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,afade=t=out:st=${Math.max(0, teaser.len - 0.15).toFixed(2)}:d=0.15[ta]`;
    g += `;[tv]${hasAudio ? '[ta]' : ''}[mv]${hasAudio ? '[ma]' : ''}concat=n=2:v=1:a=${hasAudio ? 1 : 0}[cv0]` + (hasAudio ? '[va]' : '');
    const hookAss = teaser.text && v.width ? buildHookAss(teaser.text, { until: Math.min(teaser.len, 4), width: v.width, height: v.height }) : '';
    if (hookAss) {
      const f = path.join(TMP, v.id + '-teaser.ass');
      fs.writeFileSync(f, hookAss);
      g += `;[cv0]ass=${f}:fontsdir=${FONTS}[v]`;
    } else g += ';[cv0]null[v]';
  }
  if (track) g += ';' + music.mixGraph({ hasVoice: hasAudio, dur: total, track, voiceIn: 'va' });
  else if (hasAudio) g += `;[va]${LOUDNORM},aresample=48000[aout]`;
  const script = path.join(TMP, v.id + '-lang.filter');
  fs.writeFileSync(script, g);
  const audioMap = track || hasAudio ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k'] : [];
  const r = await gpu.encodeWithFallback((venc) => ffmpeg(['-i', file, ...mInput, ...tInput, '-filter_complex_script', script, '-map', '[v]', ...audioMap, ...venc,
    '-t', total.toFixed(2), '-movflags', '+faststart', '-progress', 'pipe:1', '-y', out], progressFrom(total, onP)));
  fs.rmSync(script, { force: true });
  fs.rmSync(path.join(TMP, v.id + '-teaser.ass'), { force: true });
  if (r.code !== 0) {
    keepLog(v, 'Langfassung', r, g);
    // Ausweg: Abschnitte ohne Neukodieren des Bildes aneinanderhängen (wie bis 1.13) – klappt mit jeder ffmpeg-Version,
    // setzt aber an Keyframes an (kann an Schnitten kurz ruckeln). Mit Teaser/Spiegeln geht das nicht.
    if (!teaser && !v.mirror && !forceCopy) {
      console.warn(`[schnitt] ${v.id}: Langfassung im einfachen Verfahren (ohne Neukodieren) wiederholen`);
      return renderLongRaw(v, file, keep, hasAudio, out, onP, track, null, true);
    }
    throw new Error('Langfassung: ' + lastError(r));
  }
  return 'ok';
}

// Text-Vorlage eines Shorts: feste Kanal-Vorgabe › Claudes Wahl › Standard. LinkedIn bleibt ruhig.
function textLook(profile, t, pro) {
  if (pro) return { style: '', hookLook: '', emph: [] };
  return {
    style: STYLES[profile?.captionStyle] ? profile.captionStyle : (STYLES[t?.style] ? t.style : 'klassik'),
    hookLook: HOOK_LOOKS[profile?.hookLook] ? profile.hookLook : (HOOK_LOOKS[t?.hookLook] ? t.hookLook : 'kasten'),
    emph: (t?.emph || []).map((x) => x.word),
    emphEmoji: (t?.emph || []).filter((x) => x.emoji),
  };
}
// Emojis an Schlüsselwörtern → als Effekt (höchstens 2, nicht dicht an anderen Effekten)
function emphFx(s, words) {
  const norm = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  let n = 0;
  for (const e of s.emphEmoji || []) {
    if (n >= 2 || !fx.emojiFile(e.emoji)) continue;
    const w = (words || []).find((x) => x.s >= s.start && x.e <= s.end && norm(x.t) === norm(e.word));
    if (!w || (s.fx || []).some((f) => Math.abs(Number(f.at) - w.s) < 1.2)) continue;
    (s.fx = s.fx || []).push({ at: w.s, kind: 'emoji', emoji: e.emoji, sound: 'pop', soundIdea: '', text: '', pos: 'rechts-unten', sticker: '' });
    n++;
  }
}

// Effekte eines Shorts vorbereiten: Freeze/Zeitlupe/Zoom in die Abschnitte, Sounds und Sticker besorgen
async function prepareFx(s, profile, warn, { stickers = true } = {}) {
  const level = s.fxLevel || ai.fxLevelOf(profile);
  const r = fx.applyFx(s.parts, s.fx, { level, start: s.start, end: s.end, stickers: stickers && ai.fxStickers(profile) });
  s.parts = r.parts; s.events = r.events; s.fxLevel = level;
  for (const e of s.events) {
    if (e.sound || e.soundIdea) {
      e.soundFile = (e.sound && await sfx.get(e.sound)) || (e.soundIdea ? await sfx.custom(e.soundIdea, 1.2) : null)
        || (e.sound && !sfx.LIBRARY[e.sound] ? await sfx.custom(e.sound.replace(/[-_]/g, ' '), 1) : null);
    }
    if (e.kind === 'sticker') {
      try { e.stickerFile = await thumbs.makeSticker(e.sticker, profile?.id); } catch (x) { warn('Sticker: ' + x.message); }
    }
  }
  const missing = s.events.filter((e) => (e.sound || e.soundIdea) && !e.soundFile).length;
  if (missing && !db().fal?.key) warn('Soundeffekte brauchen den fal.ai-Schlüssel (oder eigene Sounds in musik/sfx).');
  return fx.describeFx(s.events);
}

// Bildaufbau ohne Claude: feste Facecam aus den Einstellungen, sonst Bildmitte
function defaultLayout() {
  const fc = cfg().facecam;
  const cam = fc?.enabled && fc.w > 0.02 && fc.h > 0.02 ? { x: fc.x, y: fc.y, w: fc.w, h: fc.h } : null;
  return { mode: cam ? 'cam' : 'crop', cam, focus: 0.5 };
}
// Claudes Bildaufbau übernehmen und die Facecam an ihren echten Rahmen anlegen (Kanten im Mittelbild)
async function resolveLayout(v, file, s) {
  const fc = cfg().facecam;
  const fixed = fc?.enabled && fc.w > 0.02 ? { x: fc.x, y: fc.y, w: fc.w, h: fc.h } : null;
  if (fc?.auto === false) return defaultLayout();
  const faces = facecam.facesIn(v, s.start, s.end);
  if (!s.layoutRaw && !faces) return defaultLayout();
  const L = layout.normalize(s.layoutRaw || {}, fixed);
  if (fixed) { L.cam = fixed; return L; }   // von Hand eingestellte Facecam hat Vorrang
  // Gesichter vom PC (Rechenhelfer) + von Hand korrigierte Ausschnitte des Kanals
  const r = await facecam.resolve(v, file, s.start, s.end, L, { scenes: profiles.effective(v)?.camScenes || [] });
  if (r.how) s.camHow = r.how;
  if (r.how && r.how !== 'Gesicht bestätigt') return r.L;
  const R = r.L;
  if (R.cam && v.width && v.height) {
    try { R.cam = await vision.refineBox(file, s.start, s.end, R.cam, { srcW: v.width, srcH: v.height }); } catch { /* Schätzung behalten */ }
  }
  return R;
}
// Zeiten im fertigen Short, in denen die zweite Facecam-Lage gilt (Abschnitte aus der Quelle nach switchAt)
function camSwitchExpr(parts, at) {
  const on = [];
  let off = 0;
  for (const p of parts) {
    const len = fx.partLen(p);
    if (p.b <= at) { /* ganz davor */ } else if (p.a >= at || p.hook || p.rev || p.freeze) on.push([off, off + len]);
    else on.push([off + (at - p.a) / (p.speed || 1), off + len]);
    off += len;
  }
  return on.filter(([a, b]) => b - a > 0.05).map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join('+');
}

// Short im Hochformat: Bildmitte oder Facecam oben + Spiel unten, animierte Untertitel, Grafikkarte wenn vorhanden.
// s.parts = Abschnitte der Quelle (Hook-Vorschau, Zurückspulen, Tempo-Schnitte – siehe cutfx.js); ohne parts am Stück.
// Einblendungen eines Shorts (Untertitel, Hook-Text, Effekt-Texte, Emojis/Sticker, Blitz, Wackeln) auf ein Bild legen.
// captions/extras wählen aus, was dazukommt (Kdenlive-Export rechnet Untertitel und übrige Einblendungen als eigene Ebenen).
function overlayChain({ v, s, W, H, seam, useCam, pro, words, parts, c, last, firstFx, captions = true, extras = true, shake = true, tag = '' }) {
  const tmpFiles = [];
  let graph = '';
  const clipWords = fx.mapWords(words, parts);
  if (captions && (pro ? c.linkedin?.captions !== false : c.captions?.enabled) && clipWords.length) {
    const ass = path.join(TMP, `${v.id}-s${Math.round(s.start)}.ass`);
    fs.writeFileSync(ass, pro ? buildCalmAss(clipWords, { width: W, height: H })
      : buildStyledAss(clipWords, { style: s.style || 'klassik', emph: s.emph || [], color: c.captions.color, posY: useCam ? 0.74 : 0.7 }));
    tmpFiles.push(ass);
    graph += `;[${last}]ass=${ass}:fontsdir=${FONTS}[${tag}cap]`; last = tag + 'cap';
  }
  // Hook-Text nie über das Gesicht: bei Facecam-Layout an die Naht darunter
  const hookAss = s.hook?.text && c.hookText !== false ? buildHookAss(fx.tidyText(s.hook.text, 60), { until: fx.hookTextUntil(parts, s.hook), width: W, height: H, pro, color: c.captions?.color,
    top: seam ? seam + 24 : null, look: s.hookLook || 'kasten', style: s.style || '' }) : '';
  if (hookAss && extras) {
    const f = path.join(TMP, `${v.id}-h${Math.round(s.start)}.ass`);
    fs.writeFileSync(f, hookAss); tmpFiles.push(f);
    graph += `;[${last}]ass=${f}:fontsdir=${FONTS}[${tag}hk]`; last = tag + 'hk';
  }
  // Effekte (Emojis, Blitz, Wackeln, Texte, Sticker, Sounds) – Zeiten schon im fertigen Short (cutfx.applyFx)
  // (Reaktion groß = „cam“ steckt schon im Bildaufbau)
  const fxIn = [];
  const events = extras ? s.events || [] : [];
  const shakes = events.filter((e) => e.kind === 'shake');
  if (shake && shakes.length) {
    const wob = (k) => shakes.map((e) => `if(between(t,${e.t.toFixed(2)},${(e.t + 0.45).toFixed(2)}),24*${k}(t*75)*(1-(t-${e.t.toFixed(2)})/0.45),0)`).join('+');
    graph += `;[${last}]crop=w=iw-56:h=ih-56:x='28+${wob('sin')}':y='28+${wob('cos')}',scale=${W}:${H},setsar=1[${tag}shk]`; last = tag + 'shk';
  }
  const texts = fx.uniqueTexts(events.filter((e) => e.text && ['freeze', 'replay', 'text'].includes(e.kind))
    .map((e) => ({ t: e.t, dur: Math.min(1.5, e.dur || 1.1), text: fx.tidyText(e.text) })), s.hook?.text || '');
  const fxAss = buildFxAss(texts, { width: W, height: H, color: c.captions?.color, style: s.style || '' });
  if (fxAss && extras) {
    const f = path.join(TMP, `${v.id}-fx${Math.round(s.start)}.ass`);
    fs.writeFileSync(f, fxAss); tmpFiles.push(f);
    graph += `;[${last}]ass=${f}:fontsdir=${FONTS}[${tag}fxt]`; last = tag + 'fxt';
  }
  let k = 0;
  for (const e of events) {
    if (e.kind === 'flash') {
      graph += `;color=c=white:s=${W}x${H}:r=30:d=0.35,format=rgba,fade=t=out:st=0:d=0.35:alpha=1,setpts=PTS-STARTPTS+${e.t.toFixed(3)}/TB[${tag}fl${k}]`
        + `;[${last}][${tag}fl${k}]overlay=enable='between(t,${e.t.toFixed(3)},${(e.t + 0.35).toFixed(3)})':eof_action=pass[${tag}o${k}]`;
      last = tag + 'o' + k++; continue;
    }
    const img = e.kind === 'emoji' ? fx.emojiFile(e.emoji) : e.kind === 'sticker' ? e.stickerFile : null;
    if (!img) continue;
    const D = e.dur || (e.kind === 'sticker' ? 1.6 : 1.4);
    const S = Math.round(W * (e.big ? 0.36 : e.kind === 'sticker' ? 0.46 : 0.26) / 2) * 2;
    let [px, py] = fx.POSITIONS[e.pos] || fx.POSITIONS.mitte;
    if (seam && py * H < seam + S / 2) py = (seam + S / 2 + 20) / H;   // Emojis nicht übers Gesicht
    const idx = firstFx + fxIn.length;
    fxIn.push({ img, D });
    graph += `;[${idx}:v]format=rgba,scale=256:256:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,`
      + `zoompan=z='if(lt(on,5),1+on*0.25,if(lt(on,10),2.25-(on-5)*0.05,2))':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${S}x${S}:fps=30,format=rgba,`
      + `rotate=a='0.16*sin(t*14)*exp(-t*3)':c=0x00000000,fade=t=out:st=${Math.max(0.2, D - 0.3).toFixed(2)}:d=0.3:alpha=1,setpts=PTS-STARTPTS+${e.t.toFixed(3)}/TB[${tag}em${k}]`
      + `;[${last}][${tag}em${k}]overlay=x=${Math.round(W * px)}-overlay_w/2:y=${Math.round(H * py)}-overlay_h/2:enable='between(t,${e.t.toFixed(3)},${(e.t + D).toFixed(3)})':eof_action=pass[${tag}o${k}]`;
    last = tag + 'o' + k++;
  }
  return { graph, last, fxIn, tmpFiles };
}

async function renderShortRaw(v, file, s, hasAudio, out, onP, words, track, pro = false) {
  const c = cfg();
  const vertical = v.height > v.width;
  const parts = s.parts?.length ? s.parts : [{ a: s.start, b: s.end }];
  const total = fx.totalLen(parts);
  // LinkedIn: 4:5 (1080 × 1350), 1:1 (1080 × 1080) oder 16:9 (1920 × 1080, nur aus Querformat)
  const fmt = pro ? (c.linkedin?.format === '16:9' && vertical ? '4:5' : c.linkedin?.format || '4:5') : '';
  const [W, H] = fmt === '1:1' ? [1080, 1080] : fmt === '4:5' ? [1080, 1350] : fmt === '16:9' ? [1920, 1080] : [1080, 1920];
  const even = (x) => Math.max(2, Math.round((x || 0) / 2) * 2);
  // gespiegelte Aufnahme (Knopf „Spiegeln“): Bild vor Layout/Texten spiegeln, Facecam-Ausschnitt mitspiegeln
  const mirror = !!v.mirror;
  const L = mirror ? layout.mirrorLayout(s.layout || defaultLayout()) : (s.layout || defaultLayout());
  // Zoom-Punch verschiebt das ganze Bild – im Facecam-Layout würde die Facecam aus ihrem Ausschnitt rutschen → dort ohne Zoom
  const noZoom = !pro && !vertical && L.mode === 'cam';
  const cg = fx.concatGraph(parts, { file, hasAudio, mirror, W0: v.width && !noZoom ? even(v.width) : 0, H0: v.height && !noZoom ? even(v.height) : 0 });
  let graph = cg.graph + ';';
  const nIn = parts.length;   // Eingaben 0 … nIn-1 = Abschnitte, danach Musik, Emojis/Sticker, Sounds
  // Bildaufbau: Facecam oben / Ausschnitt um die Action / Blur (layout.js); Reaktionen = Facecam kurz groß
  const reactions = (s.events || []).filter((e) => e.kind === 'cam').map((e) => ({ t: e.t, dur: e.dur || 1.6 }));
  let seam = 0, useCam = false;
  if (pro) graph += `[cv]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1[base]`;
  else if (vertical) graph += '[cv]scale=1080:-2,setsar=1[base]';
  else {
    const swExpr = L.mode === 'cam' && L.cam && L.cam2 && Number.isFinite(L.switchAt) ? camSwitchExpr(parts, L.switchAt) : '';
    if (swExpr) {
      // Facecam wechselt im Clip die Position: zwei Bildaufbauten, der zweite ab dem Wechsel drübergelegt
      const a = layout.graph('cva', 'la', { srcW: even(v.width), srcH: even(v.height), layout: L, reactions, prefix: 'a' });
      const b = layout.graph('cvb', 'lb', { srcW: even(v.width), srcH: even(v.height), layout: { ...L, cam: L.cam2 }, reactions, prefix: 'b' });
      graph += `[cv]split[cva][cvb];${a.graph};${b.graph};[la][lb]overlay=0:0:enable='${swExpr}'[base]`;
      seam = Math.max(a.seam, b.seam); useCam = true;
    } else {
      const lg = layout.graph('cv', 'base', { srcW: even(v.width), srcH: even(v.height), layout: L, reactions });
      graph += lg.graph; seam = lg.seam; useCam = lg.mode === 'cam';
    }
  }
  const firstFx = nIn + (track ? 1 : 0);
  const ov = overlayChain({ v, s, W, H, seam, useCam, pro, words, parts, c, last: 'base', firstFx });
  graph += ov.graph;
  const { tmpFiles, fxIn } = ov;
  let last = ov.last;
  const events = s.events || [];
  graph += `;[${last}]fps=30[v]`;
  let audio = [];
  let aMain = '';
  if (track) {
    graph += ';' + music.mixGraph({ hasVoice: hasAudio, idx: nIn, dur: total, track, voiceIn: 'ca' });
    aMain = 'aout';
  } else if (hasAudio) {
    graph += `;[ca]${LOUDNORM},aresample=48000[aout]`;
    aMain = 'aout';
  }
  // Sounds dazumischen (feste Lautstärke je Effekt-Stufe; Sounds sind auf −16 LUFS normalisiert)
  const sounds = events.filter((e) => e.soundFile);
  const sIn = [];
  if (sounds.length) {
    const vol = fx.FX_LEVELS[s.fxLevel]?.vol || 0.6;
    if (!aMain) { graph += `;aevalsrc=0|0:s=48000:d=${total.toFixed(3)}[aout]`; aMain = 'aout'; }
    graph += `;[${aMain}]anull[amain]`;
    const labels = ['[amain]'];
    sounds.forEach((e, i) => {
      const idx = firstFx + fxIn.length + i;
      sIn.push(e.soundFile);
      const ms = Math.round(e.t * 1000);
      graph += `;[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${vol},adelay=${ms}|${ms}[sx${i}]`;
      labels.push(`[sx${i}]`);
    });
    graph += `;${labels.join('')}amix=inputs=${labels.length}:duration=first:normalize=0,alimiter=limit=0.95[afx]`;
    aMain = 'afx';
  }
  if (aMain) audio = ['-map', `[${aMain}]`, '-c:a', 'aac', '-b:a', '160k'];
  const mInput = track ? ['-stream_loop', '-1', '-i', track.file] : [];
  const extraIn = [...fxIn.flatMap((x) => ['-loop', '1', '-framerate', '30', '-t', x.D.toFixed(2), '-i', x.img]), ...sIn.flatMap((f) => ['-i', f])];
  const script = path.join(TMP, `${v.id}-s${Math.round(s.start)}.filter`);
  fs.writeFileSync(script, graph); tmpFiles.push(script);
  const r = await gpu.encodeWithFallback((venc) => ffmpeg([...cg.inputs, ...mInput, ...extraIn,
    '-filter_complex_script', script, '-map', '[v]', ...audio, ...venc, '-t', total.toFixed(3),
    '-movflags', '+faststart', '-progress', 'pipe:1', '-y', out], progressFrom(total, onP)), { hq: true });
  if (r.code !== 0) keepLog(v, 'Short', r, graph);
  for (const f of tmpFiles) fs.rmSync(f, { force: true });
  if (r.code !== 0) throw new Error('Short: ' + lastError(r));
  return total;
}

const SEG = 15; // Länge der Bausteine einer Kurzfassung (Sekunden)

// Was soll geschnitten werden? Vorgaben aus den Einstellungen, je Video überschreibbar (v.cutPlan)
export function planOf(v) {
  const c = cfg();
  const profile = profiles.effective(v);
  const p = v.cutPlan || {};
  return {
    long: typeof p.long === 'boolean' ? p.long : c.longVersion,
    shorts: Number.isFinite(p.shorts) ? Math.max(0, Math.min(10, p.shorts)) : (Number.isFinite(profile?.shorts) ? profile.shorts : c.shorts),
    summary: Number.isFinite(p.summary) ? Math.max(0, Math.min(1800, p.summary)) : (c.summary || 0),
    wish: String(p.wish || '').slice(0, 500),
  };
}
export function setPlan(v, b = {}) {
  const p = {};
  if (typeof b.long === 'boolean') p.long = b.long;
  if (b.shorts != null && !isNaN(b.shorts)) p.shorts = Math.round(Number(b.shorts));
  if (b.summary != null && !isNaN(b.summary)) p.summary = Math.round(Number(b.summary));
  if (typeof b.wish === 'string') p.wish = b.wish.trim().slice(0, 500);
  v.cutPlan = p;
  save();
  return planOf(v);
}

// Kurzfassung: Stellen hintereinander, neu kodiert (Ton je Stelle kurz ein-/ausgeblendet gegen Knackser)
async function renderSummaryRaw(v, file, reel, hasAudio, out, onP, track, teaserText = '', teaserLen = 0) {
  const total = reel.reduce((x, r) => x + r.end - r.start, 0);
  fs.mkdirSync(TMP, { recursive: true });
  // Jeder Baustein als eigene Eingabe (-ss/-t): früher lief die ganze Aufnahme durch alle trim-Filter – lagen die Bausteine
  // nicht in zeitlicher Reihenfolge (Teaser/Höhepunkt vorne), puffer­te ffmpeg Minuten an Rohbildern und brach ab
  // („Error while processing the decoded data … Conversion failed“).
  const inputs = [];
  let g = '';
  reel.forEach((r, i) => {
    const d = Math.max(0.1, r.end - r.start);
    inputs.push('-ss', Math.max(0, r.start).toFixed(3), '-t', d.toFixed(3), '-i', file);
    g += `[${i}:v:0]${v.mirror ? 'hflip,' : ''}setpts=PTS-STARTPTS[v${i}];`;
    if (hasAudio) g += `[${i}:a:0]asetpts=PTS-STARTPTS,aresample=48000,apad,atrim=0:${d.toFixed(3)},afade=t=in:d=0.15,afade=t=out:st=${Math.max(0, d - 0.15).toFixed(3)}:d=0.15[a${i}];`;
  });
  g += reel.map((_, i) => `[v${i}]` + (hasAudio ? `[a${i}]` : '')).join('') + `concat=n=${reel.length}:v=1:a=${hasAudio ? 1 : 0}[cv${teaserText ? '0' : ''}]` + (hasAudio ? '[ca]' : '');
  const assFile = path.join(TMP, v.id + '-kurz-teaser.ass');
  if (teaserText) {
    fs.writeFileSync(assFile, buildHookAss(teaserText, { until: Math.min(4, teaserLen || 4), width: v.width || 1920, height: v.height || 1080 }));
    g += `;[cv0]ass=${assFile}:fontsdir=${FONTS}[cv]`;
  }
  let audio = [];
  if (track) { g += ';' + music.mixGraph({ hasVoice: hasAudio, idx: reel.length, dur: total, voiceIn: 'ca', track }); audio = ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k']; }
  else if (hasAudio) { g += `;[ca]${LOUDNORM},aresample=48000[aout]`; audio = ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k']; }
  const mInput = track ? ['-stream_loop', '-1', '-i', track.file] : [];
  const script = path.join(TMP, v.id + '-kurz-graph.txt');
  fs.writeFileSync(script, g);
  const r = await gpu.encodeWithFallback((venc) => ffmpeg([...inputs, ...mInput, '-filter_complex_script', script, '-map', '[cv]', ...audio, ...venc,
    '-t', total.toFixed(2), '-movflags', '+faststart', '-progress', 'pipe:1', '-y', out], progressFrom(total, onP)));
  fs.rmSync(assFile, { force: true });
  fs.rmSync(script, { force: true });
  if (r.code !== 0) { keepLog(v, 'Kurzfassung', r, g); throw new Error('Kurzfassung: ' + lastError(r)); }
}

// Render-Prüfung (qc.js) – Ergebnis am Video (v.qc), fließt in die automatische Überarbeitung
// ---------- KI-Regie (vor dem Rechnen): Ton, bester Einstieg, gesprochener Hook, Schluss ----------
const regieOn = (pro) => !pro && db().ai.regie !== false && ai.canAsk('schnitt');
const voiceHookOn = (profile) => db().ai.voiceHook !== false && !!db().fal?.key && profile?.voiceHook !== 'aus';
const perShort = () => { const n = Number(db().fal?.perShort); return Number.isFinite(n) && n >= 0 ? n : 0.10; };

async function regie(v, file, s, sents, profile, onStep) {
  const sheets = [];
  const mk = async (a, b, tag, o) => {
    const f = path.join(TMP, `${v.id}-regie-${tag}.jpg`);
    try { if (await vision.contactSheet(file, Math.max(0, a), Math.min(v.duration || b, b), f, { vertical: v.height > v.width, ...o })) sheets.push(f); } catch { /* ohne Bild */ }
  };
  fs.mkdirSync(TMP, { recursive: true });
  try {
    await mk(s.start, s.start + 3, 'a', { cols: 4, rows: 3 });
    if (s.hook && Number.isFinite(Number(s.hook.at)) && Number(s.hook.at) - s.start > 3) await mk(Number(s.hook.at) - 1.5, Number(s.hook.at) + 1.5, 'b', { cols: 4, rows: 3 });
    await mk(s.start, s.end, 'c', { cols: 3, rows: 3 });
    const said = sents?.length ? bounds.sentenceLines(sents, s.start - 10, s.end + 3, 5000) : '';
    const args = { v, s, sents, profile, sheets, said, voiceOk: voiceHookOn(profile) };
    let r = await ai.directShort(args);
    // schwacher Einstieg → ein zweiter Anlauf mit der Ansage, etwas grundlegend anderes zu finden
    if (r.hookScore && r.hookScore < 7) {
      onStep?.('Einstieg neu bauen');
      try { const r2 = await ai.directShort({ ...args, retry: { score: r.hookScore, why: r.hookWhy } }); if ((r2.hookScore || 0) > r.hookScore) r = { ...r2, retried: true }; } catch { /* erster Vorschlag bleibt */ }
    }
    return r;
  } finally { for (const f of sheets) fs.rmSync(f, { force: true }); }
}

// Automatische Ereignisse nach dem Ton (als normale Effekte in s.fx → bleiben beim Neu-Rechnen erhalten):
// Einstiegs-Sound, Zoom-Punch gegen lange Strecken ohne Ereignis (nicht im Facecam-Aufbau), Frage am Ende
const ai_hookLookFixed = (profile) => !!HOOK_LOOKS[profile?.hookLook];
function toneFx(s, words, { cam = false } = {}) {
  const L = fx.FX_LEVELS[s.fxLevel] || fx.FX_LEVELS.normal;
  if (!L.max) return;
  const list = (s.fx || []).filter((x) => x && Number.isFinite(Number(x.at))).map((x) => ({ ...x, at: Number(x.at) })).filter((x) => x.at >= s.start && x.at <= s.end);
  const lively = !['sachlich', 'entspannt', 'satisfying'].includes(s.tone);
  const from = s.hook?.mode === 'cold' ? Math.max(s.start, s.hook.at - 0.4) : s.start;
  if (lively && L.auto && s.hook?.mode !== 'preview' && !list.some((x) => x.at < from + 1.5)) list.push({ at: from + 0.05, kind: 'sound', sound: 'whoosh', auto: true });
  if (lively && L.kinds.includes('punch') && !cam) {
    const times = [from, ...list.map((x) => x.at), s.end].sort((a, b) => a - b);
    let n = 0;
    for (let i = 1; i < times.length && n < 3; i++) {
      if (times[i] - times[i - 1] <= 9) continue;
      let t = (times[i] + times[i - 1]) / 2;
      const w = (words || []).filter((x) => x.s >= t - 2 && x.s <= t + 2).sort((a, b) => Math.abs(a.s - t) - Math.abs(b.s - t))[0];
      if (w) t = w.s;
      list.push({ at: t, kind: 'punch', auto: true }); n++;
    }
  }
  if (s.endText && L.kinds.includes('text') && s.end - s.start > 8) {
    const t = s.end - 2.2;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].at > t - 1.3 && ['text', 'freeze'].includes(list[i].kind)) list.splice(i, 1);
    list.push({ at: t, kind: 'text', text: s.endText, pos: 'unten', auto: true });
  }
  // die automatischen dürfen die Effekte der KI nicht verdrängen: bei Platzmangel fliegen sie zuerst
  const own = list.filter((x) => !x.auto), auto = list.filter((x) => x.auto).slice(0, Math.max(0, L.max - Math.min(own.length, L.max - 1)));
  s.fx = [...own.slice(0, L.max - auto.length), ...auto].sort((a, b) => a.at - b.at);
}

// Gesprochener Hook (KI-Stimme über fal) in die erste Sekunde mischen; der Originalton wird darunter kurz leiser. Bild bleibt unverändert.
async function applyVoiceHook(tmp, vh, profile) {
  if (!vh?.text) return null;
  const voiceId = narr.voice(vh.voice || profile?.narrVoice).id;
  const dir = path.join(narr.DIR, 'hook');
  const f = path.join(dir, crypto.createHash('sha1').update(voiceId + '|' + vh.text).digest('hex').slice(0, 16) + '.mp3');
  if (!fs.existsSync(f)) await narr.speak({ text: vh.text, voiceId, mood: vh.mood || 'aufgeregt', file: f });
  const lufs = await integratedLufs(f);
  const gain = Number.isFinite(lufs) ? Math.max(-12, Math.min(18, -13 - lufs)) : 0;
  const hasAudio = (await signals.audioTracks(tmp)) > 0;
  const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
  const g = hasAudio
    ? `[1:a]${fmt},volume=${gain.toFixed(1)}dB,adelay=120:all=1,asplit=2[v1][v2];[0:a:0]${fmt}[o];[o][v1]sidechaincompress=threshold=0.012:ratio=10:attack=10:release=300:makeup=1[d];[d][v2]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.95[a]`
    : `[1:a]${fmt},volume=${gain.toFixed(1)}dB,adelay=120:all=1,apad[a]`;
  const out = tmp.replace(/\.mp4$/, '-vh.mp4');
  const r = await ffmpeg(['-i', tmp, '-i', f, '-filter_complex', g, '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', '-y', out]);
  if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 1000) { fs.rmSync(out, { force: true }); throw new Error(lastError(r) || 'Mischen ging nicht'); }
  fs.renameSync(out, tmp);
  return { text: vh.text, voice: voiceId, mood: vh.mood || 'aufgeregt' };
}

async function checkRender(nv, info) {
  try { nv.qc = await qc.check(nv, lib.fileOf(nv), info); save(); }
  catch (e) { console.error('Prüfung', nv.file, e.message); }
}

// fertige Datei unter freiem Namen in "geschnitten" ablegen und als Video eintragen
function publish(tmp, name, fields, raw) {
  const target = lib.freeName('geschnitten', name);
  lib.moveFile(tmp, path.join(lib.dirOf('geschnitten'), target));
  const st = fs.statSync(path.join(lib.dirOf('geschnitten'), target));
  const nv = lib.newVideo('geschnitten', target);
  Object.assign(nv, { size: st.size, mtime: st.mtimeMs }, fields);
  if (fields.source?.rawId && db().videos[fields.source.rawId]?.mirror) nv.mirror = true;
  // von Hand/über den Ordner gewählter Kanal gilt auch für die geschnittenen Videos
  if (raw?.channel) { nv.channel = raw.channel; nv.channelFrom = raw.channelFrom || 'roh'; }
  return nv;
}

// ---------- Ablauf ----------
async function runCut(v) {
  const c = cfg();
  const file = lib.fileOf(v);
  const step = (s, progress = 0) => { v.cut = { ...v.cut, state: 'running', step: s, progress: Math.round(progress) }; save(); };
  fs.mkdirSync(TMP, { recursive: true });
  const duration = v.duration || 0;
  if (!duration) throw new Error('Länge des Videos unbekannt (Datei beschädigt?).');

  // Grafikkarte noch nicht freigegeben → später schneiden (sofort prüfen, bevor teure Messungen laufen)
  if (analyse.needed(v) && !analyse.available() && shouldWaitPc(v)) throw new WaitForPc('wartet auf PC-Analyse');
  step('Lautstärke messen');
  const { values: loud, fine, hasAudio } = await loudness(file, duration);
  // OBS-Mehrspur: Stimme getrennt vom Spiel (Spur 2) → Tonfall, Spracherkennung ohne Spielgeräusche
  let vIdx = hasAudio ? signals.voiceIndex(await signals.audioTracks(file)) : null, voice = null;
  if (vIdx != null) {
    step('Stimme messen');
    const r = await loudness(file, duration, null, vIdx);
    if (signals.voiceUsable(r.values)) voice = r; else vIdx = null;
  }
  // PC-Analyse (Rechenhelfer): Stimme trennen (Demucs), Geräusche (Lachen, Schreie …), Spieltexte. Wartet ggf. auf die Freigabe.
  let an = { events: [], extra: [], lines: '' };
  if (analyse.needed(v)) {
    if (analyse.available()) {
      try { await analyse.run(v, file, { duration, voiceTrack: vIdx, onStep: (s) => step(s) }); }
      catch (e) { v.cut.warning = 'PC-Analyse: ' + e.message + ' – ohne sie weiter.'; }
    }
  }
  if (v.analyse?.at) { try { an = analyse.signals(v, duration); } catch (e) { console.error('PC-Analyse auswerten:', e.message); } }
  // Stimme aus Demucs, wenn es keine eigene Stimmspur gibt
  let whisperFile = file, whisperTrack = vIdx ?? 0;
  if (!voice && analyse.hasVoice(v)) {
    const r = await loudness(analyse.voicePath(v), duration);
    if (signals.voiceUsable(r.values)) { voice = r; whisperFile = analyse.voicePath(v); whisperTrack = 0; }
  }
  v.cut.voiceTrack = vIdx != null ? vIdx + 1 : voice ? 'pc' : null;
  step('Bildwechsel suchen');
  const scenes = await sceneChanges(file);

  let words = whisper.loadWords(v);
  let segs = words ? whisper.sentences(words) : null;
  if (!segs && c.whisper.enabled) {
    step('Sprache erkennen (Whisper)');
    try {
      words = await whisper.transcribe(whisperFile, v.id, (p, eng) => step('Sprache erkennen' + (eng ? ' – ' + eng : ' (Whisper)'), p), { track: whisperTrack });
      whisper.saveTranscript(v, words); segs = whisper.sentences(words);
    } catch (e) { v.cut.warning = e.message; segs = null; words = null; }
  }
  const events = [...(words?.events || whisper.loadEvents(v)), ...an.events];

  let cut = c.cutPauses && hasAudio ? bounds.protectWords(pauses(loud, c), words) : [];
  const removedAll = cut.reduce((s, [a, b]) => s + b - a, 0);
  if (c.cutPauses && !hasAudio) v.cut.warning = 'Keine Tonspur erkannt – nichts gekürzt.';
  if (removedAll > duration * 0.5) {
    // Sicherung: lieber nichts kürzen als das halbe Video wegwerfen (Schwelle passt dann nicht zur Aufnahme)
    v.cut.warning = `Über die Hälfte wäre als „ruhig“ entfernt worden (${whisper.fmtTime(removedAll)}) – nichts gekürzt. Schwelle in den Einstellungen prüfen.`;
    cut = [];
  }
  const keep = keepRanges(duration, cut);
  const plan = planOf(v);
  const profile = profiles.effective(v);
  const pro = profiles.isPro(profile);
  const sents = bounds.numbered(segs);
  // Tonfall je Satz (Stimme lauter als sonst, schneller, Ausrufe, Lachen …) → Claude „hört“ die Stimmung
  const pros = signals.prosody(sents, words, voice ? voice.fine : hasAudio ? fine : null, events);
  const sentsA = signals.annotate(sents, pros);
  // Twitch: Chat-Ausschläge, Zuschauer-Clips, Marker (wenn die Aufnahme einem Stream zugeordnet ist)
  let tw = { extra: [], forced: [], lines: '' };
  try { tw = await twitch.signalsFor(v, duration); } catch (e) { console.error('Twitch-Signale:', e.message); }
  let cands = [];
  if (plan.shorts > 0) {
    step('Momente finden');
    const tl = signals.timeline({ duration, loud, voice: voice?.values, scenes, events, sents, pros, cut, extra: [...tw.extra, ...an.extra] });
    let forced = tw.forced;
    // Späher: Claude liest die ganze Abschrift und meldet starke Momente (auch leise Lacher, die keine Lautstärke-Spitze haben)
    if (ai.canAsk('scout') && db().ai.scout !== false && sents.length >= 15) {
      step('KI liest die ganze Aufnahme');
      try { forced = [...forced, ...await ai.scoutMoments(v, sentsA, profile, { signals: [tw.lines, an.lines].filter(Boolean).join('\n'), wish: plan.wish, max: Math.min(20, plan.shorts * 3) })]; }
      catch (e) { v.cut.warning = 'KI-Späher: ' + e.message; }
    }
    cands = signals.peaks(tl, { duration, max: Math.min(30, Math.max(12, plan.shorts * 4)), min: Math.max(4, plan.shorts * 2), forced });
    v.cut.signals = { voice: !!voice, events: events.length, twitch: tw.extra.length, scout: forced.length - tw.forced.length, pc: an.events.length + an.extra.length };
  }
  let shorts = [];
  if (cands.length) {
    step('Highlights auswählen');
    if (ai.canAsk('schnitt')) {
      try { shorts = await ai.chooseHighlights(v, cands, segs, { ...c, shorts: plan.shorts }, profile, plan.wish, { sents: sentsA }); }
      catch (e) { v.cut.warning = 'KI-Auswahl: ' + e.message + ' – stärkste Stellen genommen.'; }
    }
    if (!shorts.length) shorts = [...cands].sort((a, b) => b.score - a.score).slice(0, plan.shorts).map((x) => ({ ...x, title: '', reason: x.why?.length ? x.why.join(', ') : 'laute/bewegte Stelle' }));
    // Schnittgrenzen einrasten: ganze Sätze, Sprechpausen, Bildwechsel – nie mitten im Satz/Wort
    const snapped = [];
    for (const x of shorts) {
      const r = bounds.snapRange(x.start, x.end, { sents, words, fine: hasAudio ? fine : null, scenes, dur: duration, minLen: c.shortMin, maxLen: c.shortMax });
      if (snapped.some((p) => r.start < p.end - 0.5 && r.end > p.start + 0.5)) continue;
      snapped.push({ ...x, start: r.start, end: r.end, snapNotes: r.notes });
    }
    shorts = snapped;
  }

  // Kurzfassung: die besten Stellen hintereinander (Ziellänge in Sekunden)
  let reel = [];
  if (plan.summary > 0 && duration > plan.summary + 20) {
    step('Kurzfassung planen');
    const want = Math.min(40, Math.ceil(plan.summary / SEG) * 3);
    // Bausteine aus ganzen Sätzen (wie Opus Clip & Co.); ohne Sprache wie bisher nach Lautstärke/Bildwechseln
    const sb = sents.length ? bounds.sentenceBlocks(sents, { loud, scenes, cut, target: SEG }) : [];
    const parts = sb.length >= 4 ? [...sb].sort((a, b) => b.score - a.score).slice(0, want).sort((a, b) => a.start - b.start)
      : candidates(loud, scenes, duration, cut, SEG, want);
    if (ai.canAsk('schnitt')) {
      try { reel = await ai.chooseSummary(v, parts, segs, plan.summary, profile, plan.wish); }
      catch (e) { v.cut.warning = 'KI-Kurzfassung: ' + e.message + ' – beste Stellen nach Lautstärke genommen.'; }
    }
    if (!reel.length) {
      let total = 0;
      for (const x of parts) { if (total >= plan.summary) break; reel.push({ start: x.start, end: x.end }); total += x.end - x.start; }
    }
    reel = reel.map((x) => bounds.snapRange(x.start, x.end, { sents, words, fine: hasAudio ? fine : null, scenes, dur: duration, minLen: 2 }))
      .sort((a, b) => a.start - b.start)
      .reduce((acc, x) => { const l = acc[acc.length - 1]; if (l && x.start <= l.end + 0.3) l.end = Math.max(l.end, x.end); else acc.push({ start: x.start, end: x.end }); return acc; }, []);
  } else if (plan.summary > 0) v.cut.warning = 'Video ist kürzer als die gewünschte Kurzfassung – keine Kurzfassung erstellt.';

  const base = path.basename(v.file, path.extname(v.file));
  const jobs = (plan.long ? 1 : 0) + shorts.length + (reel.length ? 1 : 0);
  let done = 0;
  const outputs = [];
  const sourceNote = (a, b) => `Aus „${v.file}“${a != null ? ` (${whisper.fmtTime(a)}–${whisper.fmtTime(b)})` : ''}.`;

  const getTrack = async (kind, seconds, idea, label) => {
    try {
      const t = await music.trackFor({ profile, kind, seconds, idea });
      if (t) step(label + (t.kind === 'ai' ? ' (mit KI-Musik)' : ' (mit Musik)'));
      return t;
    } catch (e) { v.cut.warning = 'Musik: ' + e.message + ' – ohne Musik geschnitten.'; return null; }
  };

  if (reel.length) {
    const label = 'Kurzfassung schneiden';
    step(label, 0);
    const tmp = path.join(TMP, v.id + '-kurz.mp4');
    const total = reel.reduce((x, r) => x + r.end - r.start, 0);
    const track = await getTrack('long', total, {}, label);
    const onP = (p) => step(label, (done + p / 100) / jobs * 100);
    try { await renderSummary(v, file, reel, hasAudio, tmp, onP, track); }
    catch (e) { if (!track) throw e; v.cut.warning = 'Mischen mit Musik ging nicht – Kurzfassung ohne Musik.'; await renderSummary(v, file, reel, hasAudio, tmp, onP, null); }
    const nv = publish(tmp, `${base} – Kurzfassung.mp4`, {
      source: { rawId: v.id, rawFile: v.file, kind: 'summary', parts: reel.map((r) => [r.start, r.end]) },
      note: sourceNote() + ` Kurzfassung aus ${reel.length} Stellen (${whisper.fmtTime(total)}).` + (plan.wish ? ' Wunsch: ' + plan.wish : '') + music.noteOf(track),
      music: track ? { kind: track.kind, name: track.name, mood: track.mood || '' } : null,
      transcriptText: segs ? reel.map((r) => whisper.textOf(segs, r.start, r.end)).join(' … ').slice(0, 20000) : '',
    }, v);
    outputs.push(nv.id); done++;
  }

  if (plan.long) {
    step('Langfassung schneiden', 0);
    const tmp = path.join(TMP, v.id + '-lang.mp4');
    const total = keep.reduce((s, [a, b]) => s + b - a, 0);
    const track = await getTrack('long', total, {}, 'Langfassung schneiden');
    let how;
    try { how = await renderLong(v, file, keep, hasAudio, tmp, (p) => step('Langfassung schneiden', (done + p / 100) / jobs * 100), track); }
    catch (e) {
      if (!track) throw e;
      v.cut.warning = 'Mischen mit Musik ging nicht – Langfassung ohne Musik.';
      how = await renderLong(v, file, keep, hasAudio, tmp, (p) => step('Langfassung schneiden', (done + p / 100) / jobs * 100), null);
    }
    if (how === 'copy') v.cut.warning = 'Langfassung im einfachen Verfahren geschnitten (ohne Neukodieren, kann an Schnittstellen kurz ruckeln) – genaue Meldung im Protokoll schnitt-fehler.';
    const removed = Math.round(cut.reduce((s, [a, b]) => s + b - a, 0));
    const nv = publish(tmp, `${base} – Langfassung.mp4`, {
      source: { rawId: v.id, rawFile: v.file, kind: 'long', removed, keep: keep.map(([a, b]) => [Math.round(a * 10) / 10, Math.round(b * 10) / 10]) },
      note: sourceNote() + (removed ? ` ${whisper.fmtTime(removed)} ruhige Abschnitte entfernt.` : '') + music.noteOf(track),
      music: track ? { kind: track.kind, name: track.name, mood: track.mood || '' } : null,
      transcriptText: segs ? whisper.textOf(segs).slice(0, 20000) : '',
    }, v);
    outputs.push(nv.id); done++;
  }
  const hookStyle = profile?.hookStyle || (pro ? 'cold' : 'auto');
  const tempoAuto = !pro && (!profile?.tempo || profile.tempo === 'auto');
  const fxAuto = !pro && profile?.fxLevel === 'auto';
  for (let i = 0; i < shorts.length; i++) {
    const s = shorts[i];
    // KI-Regie: Ton festlegen, 3 Einstiege bauen und den stärksten nehmen – bevor gerechnet wird (so entsteht nur eine Fassung)
    if (regieOn(pro) && hookStyle !== 'off') {
      step(`Short ${i + 1} von ${shorts.length}: Regie (Ton & Einstieg)`);
      try {
        const r = await ai.forVideo(v.id, () => regie(v, file, s, sentsA, profile, (m) => step(`Short ${i + 1} von ${shorts.length}: ${m}`)));
        if (r.tone) s.tone = r.tone;
        if (r.startAt != null && s.end - r.startAt >= Math.min(c.shortMin, 10)) s.start = Math.max(0, Math.round((r.startAt - 0.15) * 100) / 100);
        if (r.hook) s.hook = r.hook;
        s.regie = { hookScore: r.hookScore, hookWhy: r.hookWhy, variants: r.variants, endMode: r.endMode, retried: !!r.retried, engine: r.engine };
        s.voiceHook = r.voiceHook || ''; s.endText = r.endText || '';
      } catch (e) { console.warn('[regie]', e.message); v.cut.warning = 'Regie-Prüfung ging nicht (' + e.message + ') – Einstieg aus dem ersten Vorschlag.'; }
    }
    const T = ai.TONES[s.tone] || null;
    const tempo = tempoAuto ? (T?.tempo || 'normal') : (profile?.tempo || (pro ? 'ruhig' : 'normal'));
    if (fxAuto) s.fxLevel = T?.fx || 'normal';
    s.hook = bounds.snapHook(fx.cleanHook(s.hook, s.start, s.end, hookStyle, pro), { words, fine: hasAudio ? fine : null });
    s.parts = fx.buildParts({ start: s.start, end: s.end, hook: s.hook, words, fine: hasAudio ? fine : null, tempo });
    Object.assign(s, textLook(profile, s.text, pro));
    if (T && !ai_hookLookFixed(profile) && !s.text?.hookLook) s.hookLook = T.hookLook;
    emphFx(s, words);
    step(`Short ${i + 1} von ${shorts.length}: Bildaufbau`);
    s.layout = pro ? null : await resolveLayout(v, file, s);
    // fal-Budget je Short (neue Elemente: gesprochener Hook, Sticker); Musik läuft wie bisher über die Musik-Einstellungen
    let budget = perShort();
    const vhCost = s.voiceHook ? narr.estimateCost(s.voiceHook.length, profile?.narrVoice) : 0;
    if (s.voiceHook && vhCost > budget) s.voiceHook = '';
    budget -= s.voiceHook ? vhCost : 0;
    if (!pro) { s.fxLevel ||= ai.fxLevelOf(profile); toneFx(s, words, { cam: s.layout?.mode === 'cam' }); }
    const fxHow = await prepareFx(s, profile, (m) => { v.cut.warning = m; }, { stickers: budget >= 0.05 });
    step(`Short ${i + 1} von ${shorts.length} schneiden`);
    const tmp = path.join(TMP, `${v.id}-short${i + 1}.mp4`);
    const label = `Short ${i + 1} von ${shorts.length} schneiden`;
    const track = await getTrack('short', fx.totalLen(s.parts), { mood: s.mood, music: s.music }, label);
    try { await renderShort(v, file, s, hasAudio, tmp, (p) => step(label, (done + p / 100) / jobs * 100), words, track, pro); }
    catch (e) {
      if (!track) throw e;
      v.cut.warning = 'Mischen mit Musik ging nicht – Short ohne Musik.';
      await renderShort(v, file, s, hasAudio, tmp, (p) => step(label, (done + p / 100) / jobs * 100), words, null, pro);
    }
    let voiceHook = null;
    if (s.voiceHook) {
      step(`Short ${i + 1} von ${shorts.length}: gesprochener Einstieg`);
      try { voiceHook = await applyVoiceHook(tmp, { text: s.voiceHook, mood: ['sachlich', 'entspannt', 'satisfying'].includes(s.tone) ? 'neugierig' : 'aufgeregt' }, profile); }
      catch (e) { v.cut.warning = (e.credit ? '💳 ' : '') + 'Gesprochener Einstieg ging nicht: ' + e.message; }
    }
    const layoutHow = s.layout && v.width > v.height ? layout.describe(s.layout, s.events.filter((e) => e.kind === 'cam').length) + (s.camHow ? ` (Facecam: ${s.camHow})` : '') : '';
    const toneHow = s.tone ? `Ton: ${ai.TONES[s.tone].name}` + (s.regie?.hookScore ? `, Einstieg ${s.regie.hookScore}/10` : '') + (voiceHook ? ', gesprochener Einstieg' : '') : '';
    const how = [toneHow, fx.describe(s.hook, tempo, s.parts, s.start, s.end), fxHow, layoutHow].filter(Boolean).join(' · ');
    const nv = publish(tmp, `${base} – ${pro ? 'LinkedIn-Clip' : 'Short'} ${i + 1}.mp4`, {
      source: { rawId: v.id, rawFile: v.file, kind: 'short', start: s.start, end: s.end, hook: s.hook || null, tempo, fx: s.fx || [], layout: s.layout || null, emph: s.emph || [],
        tone: s.tone || '', voiceHook },
      edit: { hook: s.hook || null, tempo, parts: s.parts.length, how, fxHow, fxLevel: s.fxLevel, layout: s.layout || null, signals: s.signals || [], style: s.style, hookLook: s.hookLook,
        tone: s.tone || '', regie: s.regie || null, voiceHook: voiceHook?.text || '' },
      title: s.title ? s.title.slice(0, 100) : `${base} – Short ${i + 1}`,
      viral: Number.isFinite(s.viral) ? { score: s.viral, why: s.viralWhy || '', tip: s.viralTip || '', by: 'Schnitt' } : undefined,
      note: sourceNote(s.start, s.end) + (s.reason ? ' Warum: ' + s.reason : '') + (how ? ' ' + how + '.' : '')
        + (s.bySentence ? ' Grenzen: ganze Sätze.' : '') + (s.snapNotes?.length ? ' Eingerastet: ' + s.snapNotes.join(', ') + '.' : '') + music.noteOf(track),
      music: track ? { kind: track.kind, name: track.name, mood: track.mood || '' } : null,
      transcriptText: segs ? whisper.textOf(segs, s.start, s.end) : '',
    }, v);
    step(`Short ${i + 1} von ${shorts.length} prüfen`);
    await checkRender(nv, { duration: fx.totalLen(s.parts), hook: s.hook, layoutHow, fxHow, title: nv.title, freezes: s.events.filter((e) => e.kind === 'freeze').length });
    outputs.push(nv.id); done++;
  }

  v.cut = { ...v.cut, state: 'done', step: '', progress: 100, at: new Date().toISOString(), outputs, waitPc: false, retryAt: '',
    removed: Math.round(cut.reduce((s, [a, b]) => s + b - a, 0)), shorts: shorts.length };
  saveNow();
  if (c.moveRaw) lib.moveVideo(v, 'rohvideos');
  // Kanal will automatisch eine Erzählstimme auf neuen Shorts → nach dem Schnitt einreihen (Text schreibt die KI im Auftrag)
  for (const oid of outputs) {
    const o = db().videos[oid];
    if (o?.source?.kind === 'short' && narr.defaultsFor(profiles.effective(o)).auto && db().fal?.key) {
      try { enqueueNarration(o, {}); } catch (e) { console.warn('[stimme] automatisch:', e.message); }
    }
  }
}

// ---------- Warteschlange ----------
const queue = [];
let running = null;
// Zweite Spur: kurze Aufträge (Erzählstimme, Neu rechnen) laufen neben einem langen Schnitt her – aber nie zwei auf derselben Aufnahme
let runningLight = null;
const isLight = (x) => typeof x === 'object' && !!x && !!(x.narr || x.rerender);
const rawOf = (id) => { const v = db().videos[id]; return v?.source?.rawId || (v && !v.source ? v.id : ''); };
// Aufnahme, an der die große Spur gerade arbeitet ('*' = unbekannt/mehrere, z. B. Trailer)
function heavyRaw() {
  if (!running) return '';
  const r = String(running);
  if (r.startsWith('trailer-')) return '*';
  const m = /^(rev|kd|flip)-(.+)$/.exec(r);
  return m ? rawOf(m[2]) || '*' : r;
}
const lightRaw = () => (runningLight && String(runningLight).startsWith('rr-') ? rawOf(String(runningLight).slice(3)) : '');
function startLight() {
  if (runningLight) return;
  const hr = heavyRaw();
  const j = queue.findIndex((x) => isLight(x) && (x.narr || !hr || (hr !== '*' && rawOf(x.rerender) !== hr)));
  if (j < 0) return;
  const [item] = queue.splice(j, 1);
  if (item.narr) runNarration(item.narr); else runRerender(item.rerender);
}

// Zeitfenster (Nachtbetrieb): „01:00“–„07:00“, auch über Mitternacht („22:00“–„06:00“)
const minutes = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
export function inWindow(d = new Date()) {
  const w = cfg().window;
  if (!w?.enabled) return true;
  const now = d.getHours() * 60 + d.getMinutes(), a = minutes(w.from), b = minutes(w.to);
  return a <= b ? now >= a && now < b : now >= a || now < b;
}

export function enqueue(v, { force = false, now = false } = {}) {
  if (v.missing) throw new Error('Videodatei nicht gefunden.');
  if (['queued', 'running'].includes(v.cut?.state)) {
    if (now && v.cut.state === 'queued' && !priority.has(v.id)) { priority.add(v.id); v.cut = { ...v.cut, now: true }; save(); next(); }
    return;
  }
  if (v.cut?.state === 'done' && !force) return;
  v.cut = { state: 'queued', step: '', progress: 0, at: new Date().toISOString(), now: !!now };
  if (now) priority.add(v.id);
  queue.push(v.id);
  save();
  next();
}
const priority = new Set(); // „Jetzt schneiden“ von Hand: ignoriert das Zeitfenster

let windowTimer = null;
async function next() {
  startLight();
  if (running) return;
  // Wartet ein Video auf die PC-Analyse, kommt es erst wieder dran, wenn der PC frei ist oder die nächste Prüfung fällig ist
  const lr = lightRaw();
  const itemRaw = (x) => (typeof x !== 'object' ? x : x.revise ? rawOf(x.revise) : x.kdenlive ? rawOf(x.kdenlive) : x.flip ? rawOf(x.flip) : '');
  const ready = (x) => { if (isLight(x)) return false; if (lr && (x?.trailer || itemRaw(x) === lr)) return false; if (typeof x === 'object') return true; const v = db().videos[x]; return !(v?.cut?.waitPc && !v.cut.now && Date.parse(v.cut.retryAt || '') > Date.now() && !analyse.available()); };
  // Von Hand angestoßene zuerst; sonst nur im Zeitfenster
  let i = queue.findIndex((x) => (typeof x === 'object' || priority.has(x)) && ready(x));   // Überarbeitungen sind immer von Hand angestoßen
  if (i < 0 && !inWindow()) {
    clearTimeout(windowTimer);
    windowTimer = setTimeout(next, 60_000); // jede Minute nachsehen, ob das Fenster offen ist
    return;
  }
  if (i < 0) i = queue.findIndex(ready);
  if (i < 0) { clearTimeout(windowTimer); if (queue.length) windowTimer = setTimeout(next, 60_000); return; }
  const [item] = queue.splice(i, 1);
  if (!item) return;
  if (typeof item === 'object') return item.trailer ? runTrailer(item.trailer) : item.narr ? runNarration(item.narr) : item.kdenlive ? runKdenlive(item.kdenlive) : item.rerender ? runRerender(item.rerender) : item.flip ? runFlip(item.flip) : ai.forVideo(item.revise, () => runRevision(item));
  const id = item;
  priority.delete(id);
  running = id;
  const v = db().videos[id];
  try {
    if (v && !v.missing) await ai.forVideo(v.id, () => runCut(v));
  } catch (e) {
    if (e instanceof WaitForPc && v) {
      // zurück in die Warteschlange; alle 5 Minuten (oder sobald der PC frei ist) erneut
      v.cut = { ...v.cut, state: 'queued', waitPc: true, waitSince: v.cut.waitSince || new Date().toISOString(), retryAt: new Date(Date.now() + 5 * 60_000).toISOString(), step: '' };
      queue.push(v.id); saveNow();
      return;
    }
    console.error('Schnitt', v?.file, e);
    if (v) {
      v.cut = { ...v.cut, state: 'error', error: e.message, step: '' }; saveNow();
      // halbfertige Zwischendateien dieses Videos wegräumen (können mehrere GB groß sein)
      try { for (const f of fs.readdirSync(TMP)) if (f.startsWith(v.id + '-')) fs.rmSync(path.join(TMP, f), { force: true }); } catch { /* egal */ }
    }
  } finally {
    for (const f of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) if (f.startsWith(id + '-')) fs.rmSync(path.join(TMP, f), { force: true });
    running = null;
    afterRun?.();
    next();
  }
}

// ---------- Neu rendern ohne Claude (Spiegeln, Text-Stil, Facecam-Korrektur) ----------
// Gleicher Schnitt, gleiche Effekte, gleiche Musik – nur neu gerechnet; die Datei wird an Ort und Stelle ersetzt
// (Titel, Texte, Titelbild bleiben). Bei Videos ohne Schnitt-Plan (eigene fertige Videos) wird die Datei selbst gespiegelt.
export function rerenderable(v, { exportOnly = false } = {}) {
  if (!v || v.missing) return 'Videodatei nicht gefunden.';
  if (v.narration && !exportOnly) return 'Fassung mit Erzählstimme – Änderungen bitte an der Fassung ohne Stimme machen und die Stimme danach neu hinzufügen.';
  if (v.source?.kind === 'trailer') return 'Trailer bitte neu erstellen – gespiegelte Rohvideos werden dabei richtig übernommen.';
  if (['queued', 'running'].includes(v.rerender?.state) || ['queued', 'running'].includes(v.revise?.state)) return 'Wird gerade schon bearbeitet.';
  if (['uploading', 'queued', 'processing'].includes(v.yt?.state) || ['uploading', 'queued', 'processing'].includes(v.tt?.state)) return 'Wird gerade hochgeladen.';
  if (['short', 'long', 'summary'].includes(v.source?.kind)) {
    const raw = db().videos[v.source.rawId];
    if (!raw || raw.missing) return 'Das Rohvideo ist nicht mehr da – ohne Rohvideo kann nicht neu gerechnet werden.';
  }
  return '';
}
const isRaw = (v) => !v.source && ['eingang', 'eingang-profi', 'rohvideos'].includes(String(v.folder || '').split('/')[0]);
export const childrenOf = (raw) => Object.values(db().videos).filter((x) => x.source?.rawId === raw.id && !x.missing && ['short', 'long', 'summary'].includes(x.source.kind)
  && x.folder !== 'papierkorb' && !String(x.folder || '').startsWith('papierkorb'));
export function enqueueRerender(v, reason) {
  const why = rerenderable(v);
  if (why) throw new Error(why);
  v.rerender = { state: 'queued', reason, at: new Date().toISOString(), step: '', progress: 0 };
  queue.push({ rerender: v.id });
  save();
  next();
}
// Spiegeln an/aus. Rohvideo: gilt für alle künftigen Schnitte (+ auf Wunsch die schon geschnittenen neu rechnen).
// Geschnittenes Video: Rohvideo umschalten und dieses (auf Wunsch alle Geschwister) neu rechnen. Sonst Datei spiegeln.
export function toggleMirror(v, { children = false } = {}) {
  const queued = [];
  if (isRaw(v)) {
    v.mirror = !v.mirror;
    save();
    if (children) for (const c of childrenOf(v)) if (!!c.mirror !== v.mirror && !rerenderable(c)) { enqueueRerender(c, v.mirror ? 'Spiegeln' : 'Spiegeln aufheben'); queued.push(c.id); }
    return { mirror: v.mirror, queued };
  }
  const why = rerenderable(v);
  if (why) throw new Error(why);
  const want = !v.mirror;
  if (['short', 'long', 'summary'].includes(v.source?.kind)) {
    const raw = db().videos[v.source.rawId];
    raw.mirror = want;
    enqueueRerender(v, want ? 'Spiegeln' : 'Spiegeln aufheben'); queued.push(v.id);
    if (children) for (const c of childrenOf(raw)) if (c.id !== v.id && !!c.mirror !== want && !rerenderable(c)) { enqueueRerender(c, want ? 'Spiegeln' : 'Spiegeln aufheben'); queued.push(c.id); }
    return { mirror: want, queued };
  }
  v.rerender = { state: 'queued', reason: want ? 'Spiegeln' : 'Spiegeln aufheben', at: new Date().toISOString(), step: '', progress: 0 };
  queue.push({ flip: v.id });
  save(); next();
  return { mirror: want, queued: [v.id] };
}

// Musik des alten Renderings wiederfinden (gleicher Titel), sonst passend neu wählen
async function sameTrack(out, profile, kind, seconds) {
  const m = out.music;
  if (!m) return null;
  const lib1 = music.tracksFor(profile?.id).find((t) => t.name === m.name);
  const file = lib1?.file || (m.kind === 'ai' ? path.join(music.musicDir(), 'ki', m.name) : null);
  if (file && fs.existsSync(file)) return { file, kind: m.kind, name: m.name, mood: m.mood || '', lufs: await music.measure(file) };
  try { return await music.trackFor({ profile, kind, seconds, idea: { mood: m.mood } }); } catch { return null; }
}

// Standbilder für Claude/Titelbilder stammen aus der alten Datei → weg, werden bei Bedarf neu gezogen
function dropFrames(v) {
  const dir = path.join(DATA_DIR, 'ki');
  try { for (const f of fs.readdirSync(dir)) if (f.startsWith(v.id + '-') && f.endsWith('.jpg')) fs.rmSync(path.join(dir, f), { force: true }); } catch { /* egal */ }
}

function replaceFile(v, tmp) {
  const target = lib.fileOf(v);
  lib.moveFile(tmp, target);
  const st = fs.statSync(target);
  v.size = st.size; v.mtime = st.mtimeMs;
  dropFrames(v);
}

async function runRerender(id) {
  const out = db().videos[id];
  runningLight = 'rr-' + id;
  const step = (s, progress = 0) => { out.rerender = { ...out.rerender, state: 'running', step: s, progress: Math.round(progress) }; save(); };
  try {
    if (!out) return;
    const raw = db().videos[out.source.rawId];
    const file = lib.fileOf(raw);
    const src = out.source;
    const profile = profiles.effective(out);
    const pro = profiles.isPro(profile);
    fs.mkdirSync(TMP, { recursive: true });
    const tmp = path.join(TMP, `${raw.id}-rr-${out.id}${path.extname(out.file) || '.mp4'}`);
    const words = whisper.loadWords(raw);
    if (src.kind === 'short') {
      step('Lautstärke messen');
      const win = { from: Math.max(0, src.start - 10), span: src.end - src.start + 20 };
      const { fine, hasAudio } = await loudness(file, raw.duration, win);
      const s = { start: src.start, end: src.end, hook: src.hook || null, fx: src.fx || [], fxLevel: out.edit?.fxLevel, layout: out.edit?.layout || src.layout || null,
        style: pro ? '' : out.edit?.style || 'klassik', hookLook: pro ? '' : out.edit?.hookLook || 'kasten', emph: src.emph || [] };
      s.parts = fx.buildParts({ start: s.start, end: s.end, hook: s.hook, words, fine: hasAudio ? fine : null, tempo: src.tempo || 'aus' });
      step('Effekte vorbereiten');
      await prepareFx(s, profile, (m) => { out.rerender.warning = m; });
      const seconds = fx.totalLen(s.parts);
      const track = await sameTrack(out, profile, 'short', seconds);
      const onP = (p) => step('Neu rechnen', p);
      step('Neu rechnen');
      try { await renderShort(raw, file, s, hasAudio, tmp, onP, words, track, pro); }
      catch (e) { if (!track) throw e; await renderShort(raw, file, s, hasAudio, tmp, onP, words, null, pro); }
      if (src.voiceHook?.text) { try { await applyVoiceHook(tmp, src.voiceHook, profile); } catch (e) { out.rerender.warning = 'Gesprochener Einstieg ging nicht: ' + e.message; } }
    } else {
      const { fine, hasAudio } = await loudness(file, raw.duration);
      void fine;
      const keep = (src.kind === 'summary' ? src.parts : src.keep) || [];
      if (!keep.length) throw new Error('Kein Schnitt-Plan gespeichert.');
      const teaser = src.teaser || null;
      const seconds = keep.reduce((x, [a, b]) => x + b - a, 0) + (teaser ? teaser.len : 0);
      const track = await sameTrack(out, profile, 'long', seconds);
      const onP = (p) => step('Neu rechnen', p);
      step('Neu rechnen');
      const render = async (t) => {
        if (src.kind === 'summary') {
          const reel = [...(teaser ? [{ start: teaser.at, end: teaser.at + teaser.len }] : []), ...keep.map(([a, b]) => ({ start: a, end: b }))];
          await renderSummary(raw, file, reel, hasAudio, tmp, onP, t, teaser?.text || '', teaser?.len || 0);
        } else await renderLong(raw, file, keep, hasAudio, tmp, onP, t, teaser);
      };
      try { await render(track); } catch (e) { if (!track) throw e; await render(null); }
    }
    if (!fs.existsSync(tmp) || (await probeVideoLen(tmp)) < 1) throw new Error('Neu gerechnete Datei ist leer – das Original bleibt unverändert (passt der Schnitt noch zum Rohvideo?).');
    step('Datei ersetzen');
    replaceFile(out, tmp);
    out.mirror = !!raw.mirror;
    out.rerender = { ...out.rerender, state: 'done', step: '', progress: 100, doneAt: new Date().toISOString() };
    saveNow();
  } catch (e) {
    console.error('Neu rechnen', out?.file, e);
    if (out) { out.rerender = { ...out.rerender, state: 'error', error: e.message, step: '' }; saveNow(); }
  } finally {
    for (const f of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) if (f.includes(`-rr-${id}`)) fs.rmSync(path.join(TMP, f), { force: true });
    runningLight = null;
    afterRun?.();
    next();
  }
}

// ---------- Kdenlive: Schnitt als Projekt zum Weiterbearbeiten ----------
// Das Projekt greift aufs Rohvideo zu (nichts fertig gerechnet außer Einblendungen und Effekt-Stücken), Musik/Sounds auf eigenen Spuren.
// Rückweg: rendert Kdenlive ein Video in den Projektordner, übernimmt die Zentrale es für dieses Video (kdenliveTick).
export function enqueueKdenlive(v) {
  const why = rerenderable(v, { exportOnly: true }) || (['short', 'long', 'summary'].includes(v.source?.kind) ? '' : 'Nur für Shorts, Lang- und Kurzfassungen aus der Zentrale.');
  if (why) throw new Error(why);
  if (['queued', 'running'].includes(v.kdenlive?.state)) throw new Error('Projekt wird gerade erstellt.');
  v.kdenlive = { ...v.kdenlive, state: 'queued', step: '', progress: 0, error: '' };
  queue.push({ kdenlive: v.id });
  save();
  next();
}

// Lautheit eines Abschnitts (integriert, LUFS) – für die Verstärkung der Tonspur im Projekt
function integratedLufs(file, from = 0, span = 0, track = 0) {
  return new Promise((resolve) => {
    const seek = span > 0 ? ['-ss', from.toFixed(2), '-t', span.toFixed(2)] : [];
    let out = '';
    const p = spawn('nice', ['-n', '15', 'ffmpeg', '-hide_banner', '-nostdin', '-nostats', ...seek, '-i', file, '-map', `0:a:${track}`, '-vn', '-af', 'ebur128', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr.on('data', (d) => { out = (out + d).slice(-4000); });
    p.on('error', () => resolve(null));
    p.on('close', () => { const m = /I:\s+(-?[\d.]+) LUFS/g; let x, last = null; while ((x = m.exec(out))) last = Number(x[1]); resolve(Number.isFinite(last) && last > -69 ? last : null); });
  });
}
const voiceGain = (lufs) => (Number.isFinite(lufs) ? Math.max(-15, Math.min(24, -14 - lufs)) : 0);
function probeSeconds(file) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(0));
    p.on('close', () => resolve(Number(out.trim()) || 0));
  });
}

// Ebene mit Durchsichtigkeit (QuickTime Animation, RGBA – ProRes 4444 liest der Kdenlive-Renderer als deckend): Einblendungen einmal auf Schwarz, einmal auf Weiß rechnen →
// aus dem Unterschied ergibt sich die Deckkraft (auch für halbtransparente Kanten, Schatten und Blitze)
async function renderOverlayLayer(raw, s, o, layer, out) {
  const passes = [];
  for (const bg of ['black', 'white']) {
    const ov = overlayChain({ v: raw, s, W: o.W, H: o.H, seam: o.seam, useCam: o.useCam, pro: o.pro, words: o.words, parts: s.parts, c: cfg(), last: 'base', firstFx: 0,
      captions: layer === 'untertitel', extras: layer !== 'untertitel', shake: false, tag: 'k' });
    if (ov.last === 'base') { for (const f of ov.tmpFiles) fs.rmSync(f, { force: true }); return null; }
    const graph = `color=c=${bg}:s=${o.W}x${o.H}:r=30:d=${o.total.toFixed(3)},format=rgb24[base]${ov.graph};[${ov.last}]fps=30,format=gbrp[v]`;
    const script = path.join(TMP, `${raw.id}-kd-${layer}-${bg}.filter`);
    fs.writeFileSync(script, graph);
    const file = path.join(TMP, `${raw.id}-kd-${layer}-${bg}.mkv`);
    const r = await ffmpeg([...ov.fxIn.flatMap((x) => ['-loop', '1', '-framerate', '30', '-t', x.D.toFixed(2), '-i', x.img]),
      '-filter_complex_script', script, '-map', '[v]', '-c:v', 'ffv1', '-t', o.total.toFixed(3), '-y', file]);
    for (const f of [...ov.tmpFiles, script]) fs.rmSync(f, { force: true });
    if (r.code !== 0) { keepLog(raw, 'Kdenlive-Ebene ' + layer, r, graph); throw new Error('Ebene „' + layer + '“: ' + lastError(r)); }
    passes.push(file);
  }
  const r = await ffmpeg(['-i', passes[0], '-i', passes[1], '-filter_complex',
    '[0:v]format=gbrp,split[b1][b2];[1:v]format=gbrp[w];[w][b1]blend=all_mode=difference,extractplanes=g,negate[a];[b2][a]alphamerge,unpremultiply=inplace=1,format=argb[v]',
    '-map', '[v]', '-c:v', 'qtrle', '-pix_fmt', 'argb', '-y', out]);
  for (const f of passes) fs.rmSync(f, { force: true });
  if (r.code !== 0) { keepLog(raw, 'Kdenlive-Ebene ' + layer, r); throw new Error('Ebene „' + layer + '“: ' + lastError(r)); }
  return out;
}

// Effekt-Stück (Zeitlupe, Zurückspulen, Standbild, Zoom) fertig im Bildaufbau rechnen
async function renderSnippet(raw, file, p, o, hasAudio, out) {
  const even = (x) => Math.max(2, Math.round((x || 0) / 2) * 2);
  const vertical = raw.height > raw.width;
  const cg = fx.concatGraph([p], { file, hasAudio, mirror: !!raw.mirror, W0: o.L.mode !== 'cam' && !vertical ? even(raw.width) : 0, H0: o.L.mode !== 'cam' && !vertical ? even(raw.height) : 0 });
  let g = cg.graph + ';';
  if (o.pro) g += `[cv]scale=${o.W}:${o.H}:force_original_aspect_ratio=increase,crop=${o.W}:${o.H},setsar=1[base]`;
  else if (vertical) g += `[cv]scale=${o.W}:-2,pad=${o.W}:${o.H}:0:(oh-ih)/2,setsar=1[base]`;
  else g += layout.graph('cv', 'base', { srcW: even(raw.width), srcH: even(raw.height), layout: o.L }).graph;
  g += ';[base]fps=30,format=yuv420p[v]';
  if (hasAudio) g += ';[ca]aresample=48000[a]';
  const r = await gpu.encodeWithFallback((venc) => ffmpeg([...cg.inputs, '-filter_complex', g, '-map', '[v]', ...(hasAudio ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k'] : []),
    ...venc, '-t', fx.partLen(p).toFixed(3), '-y', out]), { hq: true });
  if (r.code !== 0) { keepLog(raw, 'Kdenlive-Effektstück', r, g); throw new Error('Effekt-Stück: ' + lastError(r)); }
  return out;
}

// Untertitel als SRT (zum Neu-Gestalten in Kdenlive: Projekt → Untertitel → Importieren)
function wordsToSrt(words) {
  const t = (x) => { const ms = Math.max(0, Math.round(x * 1000)); const h = Math.floor(ms / 3600e3), m = Math.floor(ms / 60e3) % 60, sec = Math.floor(ms / 1000) % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
  const lines = [];
  let cur = [];
  for (const w of words || []) {
    if (cur.length && (cur.length >= 5 || w.s - cur[0].s > 2.2 || w.s - cur[cur.length - 1].e > 0.6)) { lines.push(cur); cur = []; }
    cur.push(w);
  }
  if (cur.length) lines.push(cur);
  return lines.map((l, i) => `${i + 1}\n${t(l[0].s)} --> ${t(l[l.length - 1].e)}\n${l.map((w) => w.t).join(' ').trim()}\n`).join('\n');
}

const num2 = (x) => String(Math.round(x * 100) / 100).replace('.', ',');
const kdFolderName = (out) => path.parse(out.file).name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || out.id;

async function runKdenlive(id) {
  const out = db().videos[id];
  running = 'kd-' + id;
  const step = (st, progress = 0) => { out.kdenlive = { ...out.kdenlive, state: 'running', step: st, progress: Math.round(progress) }; save(); };
  const made = [];
  try {
    if (!out) return;
    const why = rerenderable(out, { exportOnly: true });
    if (why) throw new Error(why);
    const raw = db().videos[out.source.rawId];
    const file = lib.fileOf(raw);
    const src = out.source;
    const profile = profiles.effective(out);
    const pro = profiles.isPro(profile);
    const name = kdFolderName(out);
    const dir = path.join(lib.VIDEO_DIR, kd.FOLDER, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(TMP, { recursive: true });
    const words = whisper.loadWords(raw);
    const bin = [{ key: 'raw', resource: kd.pcPath(file), name: 'Rohvideo – ' + path.basename(file) }];
    const shareable = (f) => {
      // Dateien außerhalb der Freigabe (z. B. /data) in den Projektordner kopieren, damit der PC sie findet
      if (path.relative(lib.VIDEO_DIR, f).startsWith('..')) { const dst = path.join(dir, path.basename(f)); fs.copyFileSync(f, dst); return dst; }
      return f;
    };
    let proj, notes = [];
    const musicTrack = async (kind, seconds, fps, hasVoice) => {
      const track = await sameTrack(out, profile, kind, seconds);
      if (!track) return null;
      const len = await probeSeconds(track.file);
      if (!len) return null;
      bin.push({ key: 'music', resource: kd.pcPath(shareable(track.file)), frames: kd.frames(len, fps), name: 'Musik – ' + track.name });
      return { track, len, gain: music.levelDb(track, hasVoice) };
    };
    const loopMusic = (m, total, fps) => {
      const clips = [];
      const lenF = kd.frames(m.len, fps);
      for (let at = 0; at < total && lenF > 1; at += lenF) clips.push({ bin: 'music', in: 0, out: Math.min(lenF, total - at) - 1, at, filters: [kd.fx.volume(m.gain)] });
      return clips;
    };

    if (src.kind === 'short') {
      const fps = 30;
      step('Lautstärke messen');
      const win = { from: Math.max(0, src.start - 10), span: src.end - src.start + 20 };
      const { fine, hasAudio } = await loudness(file, raw.duration, win);
      const s = { start: src.start, end: src.end, hook: src.hook || null, fx: src.fx || [], fxLevel: out.edit?.fxLevel, layout: out.edit?.layout || src.layout || null,
        style: pro ? '' : out.edit?.style || 'klassik', hookLook: pro ? '' : out.edit?.hookLook || 'kasten', emph: src.emph || [] };
      s.parts = fx.buildParts({ start: s.start, end: s.end, hook: s.hook, words, fine: hasAudio ? fine : null, tempo: src.tempo || 'aus' });
      step('Effekte vorbereiten');
      await prepareFx(s, profile, () => {});
      const c = cfg();
      const vertical = raw.height > raw.width;
      const fmt = pro ? (c.linkedin?.format === '16:9' && vertical ? '4:5' : c.linkedin?.format || '4:5') : '';
      const [W, H] = fmt === '1:1' ? [1080, 1080] : fmt === '4:5' ? [1080, 1350] : fmt === '16:9' ? [1920, 1080] : [1080, 1920];
      const even = (x) => Math.max(2, Math.round((x || 0) / 2) * 2);
      const srcW = even(raw.width), srcH = even(raw.height);
      const L0 = raw.mirror ? layout.mirrorLayout(s.layout || defaultLayout()) : (s.layout || defaultLayout());
      const layoutAt = (t) => (L0.mode === 'cam' && L0.cam2 && Number.isFinite(L0.switchAt) && t >= L0.switchAt ? { ...L0, cam: L0.cam2 } : L0);
      const geo = (L) => (pro || vertical
        ? { seam: 0, layers: [{ role: 'game', src: null, dst: (() => { const sc = pro ? Math.max(W / srcW, H / srcH) : W / srcW; const w = srcW * sc, h = srcH * sc; return { x: (W - w) / 2, y: (H - h) / 2, w, h }; })() }] }
        : layout.geometry({ srcW, srcH, layout: L, W, H }));
      const seam = geo(L0).seam;
      const useCam = !pro && !vertical && L0.mode === 'cam' && !!L0.cam;
      step('Stimme messen');
      const gain = hasAudio ? voiceGain(await integratedLufs(file, s.start, s.end - s.start)) : 0;
      const V1 = [], V2 = [], A1 = [], links = [];
      let cum = 0, n = 0;
      for (const [i, p] of s.parts.entries()) {
        const len = fx.partLen(p);
        const at = kd.frames(cum, fps), endF = kd.frames(cum + len, fps);
        cum += len;
        if (endF <= at) continue;
        if (p.zoom || p.rev || p.freeze || p.speed) {
          step(`Effekt-Stück ${++n} rechnen`, 20);
          const sn = path.join(dir, `stueck-${i + 1}.mp4`);
          await renderSnippet(raw, file, p, { W, H, L: layoutAt(p.a), pro }, hasAudio, sn); made.push(sn);
          bin.push({ key: 'sn' + i, resource: kd.pcPath(sn), frames: endF - at + 2, name: `Effekt-Stück ${i + 1} (${p.freeze ? 'Standbild' : p.rev ? 'Zurückspulen' : p.speed ? 'Zeitlupe' : 'Zoom'})` });
          V1.push({ bin: 'sn' + i, in: 0, out: endF - at - 1, at });
          if (hasAudio) { A1.push({ bin: 'sn' + i, in: 0, out: endF - at - 1, at, filters: gain ? [kd.fx.volume(gain)] : [] }); links.push([V1.length, A1.length]); }
          continue;
        }
        const inF = kd.frames(p.a, fps), outF = inF + (endF - at) - 1;
        const g = geo(layoutAt(p.a));
        const pre = raw.mirror ? [kd.fx.mirror()] : [];
        const fl = (ly) => [...pre, ...kd.placeRegion(srcW, srcH, ly.src, ly.dst, W, H), ...(ly.blur ? [kd.fx.blur(), kd.fx.darken()] : [])];
        V1.push({ bin: 'raw', in: inF, out: outF, at, filters: fl(g.layers[0]) });
        if (g.layers[1]) V2.push({ bin: 'raw', in: inF, out: outF, at, filters: fl(g.layers[1]) });
        if (hasAudio) { A1.push({ bin: 'raw', in: inF, out: outF, at, filters: gain ? [kd.fx.volume(gain)] : [] }); links.push([V1.length, A1.length]); }
      }
      const total = kd.frames(cum, fps);
      // Einblendungen als durchsichtige Ebenen
      const o = { W, H, seam, useCam, pro, words, total: total / fps };
      const layers = [];
      for (const [layer, label] of [['untertitel', 'Untertitel'], ['einblendungen', 'Einblendungen']]) {
        step(`${label} rechnen`, 60);
        const f = await renderOverlayLayer(raw, s, o, layer, path.join(dir, `${layer}.mov`));
        if (f) { made.push(f); bin.push({ key: layer, resource: kd.pcPath(f), frames: total, name: label }); layers.push({ type: 'video', name: label, clips: [{ bin: layer, in: 0, out: total - 1, at: 0 }] }); }
      }
      const clipWords = fx.mapWords(words, s.parts);
      if (clipWords.length) { fs.writeFileSync(path.join(dir, 'untertitel.srt'), wordsToSrt(clipWords)); made.push(path.join(dir, 'untertitel.srt')); }
      // Musik und Soundeffekte
      step('Musik und Sounds', 85);
      const m = await musicTrack('short', total / fps, fps, hasAudio);
      const sounds = (s.events || []).filter((e) => e.soundFile && fs.existsSync(e.soundFile));
      const vol = fx.FX_LEVELS[s.fxLevel]?.vol || 0.6;
      const A3 = sounds.map((e, i) => {
        const key = 'sfx' + i;
        bin.push({ key, resource: kd.pcPath(shareable(e.soundFile)), frames: fps * 10, name: 'Sound – ' + path.parse(e.soundFile).name, lenFile: e.soundFile });
        return { bin: key, in: 0, out: 0, at: kd.frames(e.t, fps), filters: [kd.fx.volume(20 * Math.log10(vol))] };
      });
      for (const c2 of A3) { const b = bin.find((x) => x.key === c2.bin); const len = await probeSeconds(b.lenFile); b.frames = Math.max(2, kd.frames(len, fps)); c2.out = b.frames - 1; delete b.lenFile; }
      const tracks = [
        ...(A3.length ? [{ type: 'audio', name: 'Sounds', clips: A3 }] : []),
        ...(m ? [{ type: 'audio', name: 'Musik', clips: loopMusic(m, total, fps) }] : []),
        ...(hasAudio ? [{ type: 'audio', name: 'Ton', clips: A1 }] : []),
        { type: 'video', name: useCam ? 'Spiel' : 'Bild', clips: V1 },
        ...(V2.length ? [{ type: 'video', name: 'Facecam', clips: V2 }] : []),
        ...layers,
      ];
      const iA1 = tracks.findIndex((t) => t.name === 'Ton'), iV1 = tracks.findIndex((t) => t.name === 'Spiel' || t.name === 'Bild');
      proj = { w: W, h: H, fps, tracks, links: links.map(([v1, a1]) => [{ track: iV1, at: V1[v1 - 1].at }, { track: iA1, at: A1[a1 - 1].at }]) };
      if (s.events?.some((e) => e.kind === 'shake')) notes.push('„Wackeln“ ist nicht im Projekt (geht nur beim Rechnen in der Zentrale).');
      if (s.events?.some((e) => e.kind === 'cam')) notes.push('„Reaktion groß“ (Facecam kurz groß) ist nicht im Projekt.');
    } else {
      step('Bildrate messen');
      const fps = await probeFps(file);
      const keep = (src.kind === 'summary' ? src.parts : src.keep) || [];
      if (!keep.length) throw new Error('Kein Schnitt-Plan gespeichert.');
      const hasAudio = (await signals.audioTracks(file)) > 0;
      step('Stimme messen');
      const gain = hasAudio ? voiceGain(await integratedLufs(file)) : 0;
      const W = Math.max(2, Math.round((raw.width || 1920) / 2) * 2), H = Math.max(2, Math.round((raw.height || 1080) / 2) * 2);
      const V1 = [], A1 = [], links = [];
      let at = 0;
      const teaser = src.teaser || null;
      if (teaser?.len > 0) {
        step('Teaser rechnen', 20);
        const sn = path.join(dir, 'teaser.mp4');
        const hookAss = teaser.text ? buildHookAss(teaser.text, { until: Math.min(teaser.len, 4), width: W, height: H }) : '';
        const assF = path.join(TMP, `${raw.id}-kd-teaser.ass`);
        if (hookAss) fs.writeFileSync(assF, hookAss);
        const vf = `${raw.mirror ? 'hflip,' : ''}fps=${fps}${hookAss ? `,ass=${assF}:fontsdir=${FONTS}` : ''},format=yuv420p`;
        const r = await gpu.encodeWithFallback((venc) => ffmpeg(['-ss', teaser.at.toFixed(3), '-t', teaser.len.toFixed(3), '-i', file, '-map', '0:v:0', ...(hasAudio ? ['-map', '0:a:0', '-c:a', 'aac'] : []),
          '-vf', vf, ...venc, '-y', sn]), { hq: true });
        fs.rmSync(assF, { force: true });
        if (r.code !== 0) { keepLog(raw, 'Kdenlive-Teaser', r); throw new Error('Teaser: ' + lastError(r)); }
        made.push(sn);
        const len = kd.frames(teaser.len, fps);
        bin.push({ key: 'teaser', resource: kd.pcPath(sn), frames: len + 2, name: 'Teaser' });
        V1.push({ bin: 'teaser', in: 0, out: len - 1, at });
        if (hasAudio) { A1.push({ bin: 'teaser', in: 0, out: len - 1, at, filters: gain ? [kd.fx.volume(gain)] : [] }); links.push(at); }
        at += len;
      }
      for (const [a, b] of keep) {
        const inF = kd.frames(a, fps), outF = kd.frames(b, fps) - 1;
        if (outF < inF) continue;
        V1.push({ bin: 'raw', in: inF, out: outF, at, filters: raw.mirror ? [kd.fx.mirror()] : [] });
        if (hasAudio) { A1.push({ bin: 'raw', in: inF, out: outF, at, filters: gain ? [kd.fx.volume(gain)] : [] }); links.push(at); }
        at += outF - inF + 1;
      }
      step('Musik', 80);
      const m = await musicTrack('long', at / fps, fps, hasAudio);
      const tracks = [
        ...(m ? [{ type: 'audio', name: 'Musik', clips: loopMusic(m, at, fps) }] : []),
        ...(hasAudio ? [{ type: 'audio', name: 'Ton', clips: A1 }] : []),
        { type: 'video', name: 'Bild', clips: V1 },
      ];
      const iA1 = tracks.findIndex((t) => t.name === 'Ton'), iV1 = tracks.length - 1;
      proj = { w: W, h: H, fps, tracks, links: hasAudio ? links.map((x) => [{ track: iV1, at: x }, { track: iA1, at: x }]) : [] };
      if (src.kind === 'summary') notes.push('Die kurzen Ein-/Ausblendungen des Tons zwischen den Bausteinen sind nicht im Projekt.');
    }
    // Erzählstimme (Fassung „mit Stimme“): eigene Tonspur, Musik dieser Fassung ggf. als Musik-Spur
    if (out.narration?.clips?.length) {
      const clips = [];
      for (const [i, c] of out.narration.clips.entries()) {
        if (!fs.existsSync(c.file)) continue;
        const key = 'narr' + i;
        const len = await probeSeconds(c.file);
        bin.push({ key, resource: kd.pcPath(shareable(c.file)), frames: Math.max(2, kd.frames(len, proj.fps)), name: `Erzählstimme ${i + 1}` });
        clips.push({ bin: key, in: 0, out: Math.max(2, kd.frames(len, proj.fps)) - 1, at: kd.frames(c.at, proj.fps), filters: [kd.fx.volume(c.gain || 0)] });
      }
      if (clips.length) proj.tracks.unshift({ type: 'audio', name: 'Erzählstimme', clips });
      if (out.narration.music?.file && fs.existsSync(out.narration.music.file) && !proj.tracks.some((t) => t.name === 'Musik')) {
        const len = await probeSeconds(out.narration.music.file);
        bin.push({ key: 'nmusic', resource: kd.pcPath(shareable(out.narration.music.file)), frames: Math.max(2, kd.frames(len, proj.fps)), name: 'Musik – ' + path.basename(out.narration.music.file) });
        const total = Math.max(...proj.tracks.flatMap((t) => t.clips.map((c) => c.at + c.out - c.in + 1)));
        const lenF = kd.frames(len, proj.fps), mclips = [];
        for (let at = 0; at < total && lenF > 1; at += lenF) mclips.push({ bin: 'nmusic', in: 0, out: Math.min(lenF, total - at) - 1, at, filters: [kd.fx.volume(out.narration.music.gain || 0)] });
        proj.tracks.unshift({ type: 'audio', name: 'Musik', clips: mclips });
      }
      // Spur-Nummern der Verknüpfungen verschieben sich um die vorne eingefügten Spuren
      const shift = proj.tracks.filter((t) => t.name === 'Erzählstimme' || (t.name === 'Musik' && t.clips[0]?.bin === 'nmusic')).length;
      proj.links = (proj.links || []).map((pair) => pair.map((l) => ({ ...l, track: l.track + shift })));
      notes.push('Die Erzählstimme liegt auf der Spur „Erzählstimme“ (Untertitel der Stimme sind nicht im Projekt).');
    }
    // Rohvideo-Länge in Bildern der Projekt-Bildrate
    bin[0].frames = Math.max(2, kd.frames(raw.duration || (await probeSeconds(file)), proj.fps));
    if (proj.tracks.some((t) => t.name === 'Musik')) notes.push('Die Musik wird unter der Stimme nicht automatisch leiser (das macht die Zentrale beim Rechnen) – Lautstärke bei Bedarf selbst anpassen.');
    const projFile = path.join(dir, name + '.kdenlive');
    // Vom Kunden schon bearbeitetes Projekt nicht überschreiben
    const item = kd.cfg().items.find((x) => x.outId === out.id);
    if (fs.existsSync(projFile) && item && fs.statSync(projFile).mtimeMs > Date.parse(item.at) + 5000) {
      fs.renameSync(projFile, path.join(dir, `${name} – alt ${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.kdenlive`));
    }
    fs.writeFileSync(projFile, kd.build({ ...proj, name, root: kd.pcPath(dir), bin, notes: notes.join('\n') }));
    const help = [
      `Kdenlive-Projekt aus Micha’s Video-Zentrale – ${out.file}`, '',
      'Öffnen: Kdenlive → Datei → Öffnen → ' + name + '.kdenlive',
      'Spuren: Ton (dein Mikro/Originalton), Musik, Sounds; Bild bzw. Spiel + Facecam (aus dem Rohvideo), darüber Untertitel und Einblendungen als durchsichtige Ebenen.',
      'Untertitel neu gestalten: Spur „Untertitel“ ausblenden, dann Projekt → Untertitel → Importieren → untertitel.srt.',
      '', 'Zurück in die Zentrale: Projekt → Rendern → als MP4 in DIESEN Ordner speichern (Name egal) → „In Datei rendern“.',
      'Die Zentrale übernimmt das fertige Video innerhalb von 1–2 Minuten nach dem Rendern für „' + out.file + '“ (Titel, Beschreibung und Titelbild bleiben).',
      ...(notes.length ? ['', 'Hinweise:', ...notes.map((x) => '- ' + x)] : []),
      '', 'Mit Claude (Kdenlive-MCP) bearbeiten – Hinweise für Claude:',
      '- Kdenlive mit diesem Projekt vorher schließen, sonst überschreibt Kdenlive die Änderungen beim Speichern.',
      '- Spuren: ' + proj.tracks.map((t) => `„${t.name}“ (${t.type === 'audio' ? 'Ton' : 'Bild'})`).join(', ') + '.',
      '- Ein Ausschnitt aus dem Rohvideo liegt gleichzeitig auf „Ton“ und „Bild“ bzw. „Spiel“ und „Facecam“ (gleiche Stelle auf der Zeitleiste) – beim Schneiden, Kürzen oder Verschieben immer alle diese Spuren gleich ändern.',
      '- „Untertitel“ und „Einblendungen“ sind fertig gerechnete Ebenen über die ganze Länge – nach Schnittänderungen passen sie nicht mehr genau; dann in der Zentrale neu rechnen lassen oder die Ebene ausblenden.',
      '- Zeitangaben in Bildern: ' + num2(proj.fps) + ' Bilder je Sekunde.',
    ];
    fs.writeFileSync(path.join(dir, 'LIESMICH.txt'), help.join('\r\n') + '\r\n');
    const at = new Date().toISOString();
    const c = kd.cfg();
    c.items = [...c.items.filter((x) => x.outId !== out.id), { outId: out.id, dir: path.relative(lib.VIDEO_DIR, dir), name, at }].slice(-200);
    out.kdenlive = { state: 'done', step: '', progress: 100, at, dir: path.relative(lib.VIDEO_DIR, dir), project: kd.winPath(kd.pcPath(projFile)), notes };
    saveNow();
  } catch (e) {
    console.error('Kdenlive-Projekt', out?.file, e);
    if (out) { out.kdenlive = { ...out.kdenlive, state: 'error', error: e.message, step: '' }; saveNow(); }
  } finally {
    for (const f of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) if (f.includes('-kd-')) fs.rmSync(path.join(TMP, f), { force: true });
    running = null;
    afterRun?.();
    next();
  }
}

// ---------- Erzählstimme (KI-Stimme über fal in den Sprechpausen) ----------
export function narratable(v) {
  if (!v || v.missing) return 'Videodatei nicht gefunden.';
  if (isRaw(v)) return 'Die Erzählstimme kommt auf fertige Videos (Shorts, Lang- und Kurzfassungen), nicht aufs Rohvideo.';
  if (v.narration) return 'Diese Fassung hat schon eine Erzählstimme.';
  if (['queued', 'running'].includes(v.narr?.state)) return 'Erzählstimme wird gerade erzeugt.';
  if (['queued', 'running'].includes(v.rerender?.state) || ['queued', 'running'].includes(v.revise?.state)) return 'Wird gerade schon bearbeitet.';
  if (['uploading', 'queued', 'processing'].includes(v.yt?.state) || ['uploading', 'queued', 'processing'].includes(v.tt?.state)) return 'Wird gerade hochgeladen.';
  return '';
}

// Wörter der fertigen Fassung in ihrer eigenen Zeit (Lang-/Kurzfassung aus der Rohvideo-Abschrift, sonst die Datei selbst erkennen)
async function outputWords(out, onStep) {
  const src = out.source || {};
  const raw = src.rawId && db().videos[src.rawId];
  if ((src.kind === 'long' || src.kind === 'summary') && raw) {
    const rawWords = whisper.loadWords(raw);
    const keep = (src.kind === 'summary' ? src.parts : src.keep) || [];
    if (rawWords?.length && keep.length) {
      const parts = [...(src.teaser ? [{ a: src.teaser.at, b: src.teaser.at + src.teaser.len }] : []), ...keep.map(([a, b]) => ({ a, b }))];
      return fx.mapWords(rawWords, parts);
    }
  }
  let w = whisper.loadWords(out);
  if (!w && cfg().whisper?.enabled !== false) {
    onStep?.('Sprache erkennen');
    try { w = await whisper.transcribe(lib.fileOf(out), out.id, (p) => onStep?.('Sprache erkennen', p)); whisper.saveTranscript(out, w); }
    catch (e) { console.warn('[stimme] Spracherkennung:', e.message); w = []; }
  }
  return w || [];
}

// Sprechpausen: Lücken ohne Wörter (mind. 1,2 s). Gibt es am Anfang/Ende keine, darf die Stimme dort über den (dann leiseren) Ton sprechen.
function speechGaps(words, duration) {
  const raw = [];
  let t = 0;
  for (const w of words) { if (w.s - t >= 1.2) raw.push([t, w.s]); t = Math.max(t, w.e); }
  if (duration - t >= 1.2) raw.push([t, duration]);
  let gaps = raw.map(([a, b]) => ({ from: a + (a > 0 ? 0.2 : 0.1), to: b - 0.15 }));
  if (!gaps.length || gaps[0].from > 1.5) gaps.unshift({ from: 0.1, to: Math.min(duration, 5), over: true });
  if (gaps[gaps.length - 1].to < duration - 2) gaps.push({ from: Math.max(0, duration - 5), to: duration - 0.1, over: true });
  // lange Videos: nur die längsten Pausen (Anfang und Ende bleiben)
  if (gaps.length > 60) {
    const first = gaps[0], last = gaps[gaps.length - 1];
    const mid = gaps.slice(1, -1).sort((x, y) => (y.to - y.from) - (x.to - x.from)).slice(0, 58).sort((x, y) => x.from - y.from);
    gaps = [first, ...mid, last];
  }
  return gaps.map((g, i) => ({ ...g, i: i + 1, chars: Math.max(20, Math.min(220, Math.floor((g.to - g.from) * 14))) })).filter((g) => g.to - g.from >= 0.8);
}

// Durchgehend erzählen (Originalton aus bzw. „fast durchgehend“): das ganze Video in Abschnitte teilen, die Stimme darf jederzeit sprechen
function talkSlots(duration) {
  const len = Math.max(5, duration / 60);
  const out = [];
  for (let a = 0.2; a < duration - 1.5; a += len) out.push({ from: a, to: Math.min(duration - 0.1, a + len - 0.3) });
  // der letzte Abschnitt braucht Platz für die Schlussfrage
  if (out.length > 1 && out[out.length - 1].to - out[out.length - 1].from < 4.5) { const l = out.pop(); out[out.length - 1].to = l.to; }
  return out.map((g, i) => ({ ...g, i: i + 1, chars: Math.max(30, Math.min(260, Math.floor((g.to - g.from) * 13))) }));
}

// Text schreiben lassen → Sätze mit Zeitpunkt (Sekunde in der fertigen Fassung)
export async function narrationScript(out, opts = {}, onStep) {
  const profile = profiles.effective(out);
  const o = { ...narr.defaultsFor(profile), ...opts };
  const file = lib.fileOf(out);
  const duration = out.duration || (await probeVideoLen(file));
  const words = await outputWords(out, onStep);
  const talk = o.orig === 'aus' || o.amount === 'durchgehend';
  const gaps = talk ? talkSlots(duration) : speechGaps(words, duration);
  // Bilder aus dem Video, damit die KI beschreiben kann, was passiert (Kontaktbögen mit Sekunde)
  const sheets = [];
  onStep?.('Bilder ansehen');
  const nSheets = duration > 240 ? 3 : duration > 70 ? 2 : 1;
  const vert = (out.height || 0) > (out.width || 0) || out.source?.kind === 'short';
  for (let k = 0; k < nSheets; k++) {
    const a = (duration / nSheets) * k, b = (duration / nSheets) * (k + 1);
    const f = path.join(TMP, `${out.id}-stimme-bogen-${k}.jpg`);
    fs.mkdirSync(TMP, { recursive: true });
    try { if (await vision.contactSheet(file, a, b, f, { cols: 4, rows: 3, vertical: vert })) sheets.push(f); } catch { /* ohne Bild weiter */ }
  }
  const lines = [];
  let line = [], t0 = null;
  for (const w of words) { if (t0 == null) t0 = w.s; line.push(w.t); if (/[.!?…]$/.test(w.t) || line.length >= 12) { lines.push(`${t0.toFixed(1)}: ${line.join(' ')}`); line = []; t0 = null; } }
  if (line.length) lines.push(`${t0.toFixed(1)}: ${line.join(' ')}`);
  onStep?.('Text schreiben');
  const r = await ai.forVideo(out.id, () => ai.narrationScript({ kind: out.source?.kind || 'short', duration, transcript: lines.join('\n').slice(0, 30000), gaps,
    title: out.title || out.file, summary: out.ai?.summary || '', profile, style: o.style, amount: o.amount, name: o.name, company: o.company, wish: o.wish || '', cuts: o.cuts !== false,
    context: o.context || '', talk, origOff: o.orig === 'aus', sheets }))
    .finally(() => { for (const f of sheets) fs.rmSync(f, { force: true }); });
  const res = r.lines.map((x) => { const g = gaps.find((y) => y.i === x.gap); return { at: Math.round(g.from * 10) / 10, text: x.text, mood: x.mood, max: g.chars }; })
    .sort((a, b) => a.at - b.at);
  // Abschluss ist immer eine Frage an die Zuschauer (Wunsch Kunde): fehlt sie, kommt eine passende Standardfrage in die letzte Pause
  const end = gaps[gaps.length - 1];
  const last = res[res.length - 1];
  if (end && (!last || last.at < end.from - 0.05 || !/\?/.test(last.text))) {
    const q = { fragend: 'Was hättet ihr an dieser Stelle gemacht? Schreibt\'s in die Kommentare!', witzig: 'Ehrlich jetzt – hättet ihr das besser gemacht? Ab in die Kommentare!',
      ruhig: 'Wie würdet ihr das machen? Schreibt es gern in die Kommentare.' }[o.style] || 'Was meint ihr? Schreibt\'s in die Kommentare!';
    if (last && last.at >= end.from - 0.05) res.pop();
    res.push({ at: Math.round(Math.max(end.from, end.to - 4.5) * 10) / 10, text: q, mood: 'neugierig', max: end.chars, auto: true });
  }
  return { lines: res, cuts: cleanCuts(r.cuts || [], words, duration), engine: r.engine, duration };
}

// Harte Schnitte prüfen: nicht ins Wort, nicht in die ersten 1,5 s / letzten 3 s, keine Überlappung, zusammen höchstens 25 %
function cleanCuts(cuts, words, duration) {
  const out = [];
  let total = 0;
  for (const c0 of [...cuts].sort((a, b) => a.from - b.from)) {
    let from = Math.max(1.5, Number(c0.from)), to = Math.min(duration - 3, Number(c0.to));
    for (const w of words || []) {
      if (w.s < from && w.e > from) from = w.e + 0.05;   // nicht mitten ins Wort
      if (w.s < to && w.e > to) to = w.s - 0.05;
    }
    if (!(to - from >= 0.5) || out.some((x) => from < x.to && to > x.from)) continue;
    if (total + (to - from) > duration * 0.25) break;
    total += to - from;
    out.push({ from: Math.round(from * 100) / 100, to: Math.round(to * 100) / 100, why: c0.why || '' });
  }
  return out;
}
// Zeitpunkt nach dem Herausschneiden (liegt er im Schnitt: auf den Schnitt)
const afterCuts = (t, cuts) => cuts.reduce((x, c) => (t >= c.to ? x - (c.to - c.from) : t > c.from ? x - (t - c.from) : x), t);

export function enqueueNarration(v, body = {}) {
  const why = narratable(v);
  if (why) throw new Error(why);
  const clean = (t) => String(t || '').replace(/[\u0000-\u001f[\]<>{}\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  const lines = Array.isArray(body.lines) ? body.lines.map((x) => ({ at: Math.max(0, Number(x.at) || 0), text: clean(x.text), mood: narr.MOODS[x.mood] ? x.mood : 'neugierig' }))
    .filter((x) => x.text).slice(0, 80) : null;
  const opts = {};
  if (body.voice) opts.voice = narr.voice(body.voice).id;
  for (const k of ['style', 'amount']) if (body[k]) opts[k] = String(body[k]);
  if (narr.ORIG[body.orig]) opts.orig = body.orig;
  for (const k of ['music', 'captions', 'cuts']) if (typeof body[k] === 'boolean') opts[k] = body[k];
  if (body.wish) opts.wish = clean(body.wish);
  if (typeof body.context === 'string') opts.context = clean(body.context);
  const cuts = Array.isArray(body.cutList) ? body.cutList.map((c) => ({ from: Number(c.from), to: Number(c.to), why: clean(c.why) }))
    .filter((c) => Number.isFinite(c.from) && Number.isFinite(c.to) && c.to - c.from >= 0.3).slice(0, 60) : null;
  v.narr = { state: 'queued', step: '', progress: 0, error: '', at: new Date().toISOString(), lines, cuts, opts };
  queue.push({ narr: v.id });
  save();
  next();
}

async function runNarration(id) {
  const out = db().videos[id];
  runningLight = 'narr-' + id;
  let lastStep = '';
  const step = (st, progress = 0) => { lastStep = st; out.narr = { ...out.narr, state: 'running', step: st, progress: Math.round(progress) }; save(); };
  const workDir = path.join(narr.DIR, `${id}-${Date.now()}`);
  try {
    if (!out) return;
    const profile = profiles.effective(out);
    const o = { ...narr.defaultsFor(profile), ...(out.narr?.opts || {}) };
    const file = lib.fileOf(out);
    const duration = out.duration || (await probeVideoLen(file));
    let lines = out.narr?.lines;
    let cuts = out.narr?.cuts || [];
    if (!lines?.length) { const sc = await narrationScript(out, o, step); lines = sc.lines; cuts = sc.cuts; out.narr = { ...out.narr, lines, cuts }; }
    if (!lines.length) throw new Error('Die KI hat keinen Text geschrieben.');
    cuts = cleanCuts(cuts, null, duration);
    const newDur = duration - cuts.reduce((x, c) => x + c.to - c.from, 0);
    lines = lines.map((l) => ({ ...l, at: Math.max(0, afterCuts(l.at, cuts)) }));
    // Stimme je Satz (über fal); Lautstärke auf etwa −15 LUFS bringen
    const clips = [];
    for (const [i, l] of lines.entries()) {
      step(`Stimme ${i + 1}/${lines.length}`, 10 + (i / lines.length) * 55);
      const f = path.join(workDir, `satz-${String(i + 1).padStart(2, '0')}.mp3`);
      await narr.speak({ text: l.text, voiceId: o.voice, mood: l.mood, file: f });
      const len = await probeSeconds(f);
      const lufs = await integratedLufs(f);
      clips.push({ file: f, text: l.text, at: l.at, len, gain: Number.isFinite(lufs) ? Math.max(-12, Math.min(18, -15 - lufs)) : 0 });
    }
    // Zeitplan: nicht überlappen, nicht übers Ende hinaus
    let prevEnd = 0;
    for (const c of clips) { c.at = Math.max(c.at, prevEnd + 0.15); if (c.at + c.len > newDur - 0.05) c.at = Math.max(prevEnd + 0.05, newDur - c.len - 0.05); prevEnd = c.at + c.len; }
    // Musik auf Wunsch (nur wenn die Fassung noch keine hat)
    let mus = null;
    const hasAudio = (await signals.audioTracks(file)) > 0;
    // Originalton: voll (wird unter der Stimme leiser), leise (−14 dB, z. B. Kinder/Lärm im Hintergrund) oder aus
    const orig = narr.ORIG[o.orig] ? o.orig : 'voll';
    const useOrig = hasAudio && orig !== 'aus';
    if (o.music && (!out.music || orig === 'aus')) {
      step('Musik besorgen', 68);
      const kind = out.source?.kind === 'short' ? 'short' : 'long';
      let t = null;
      try { t = await music.trackFor({ profile, kind, seconds: newDur, idea: { mood: profile?.musicMood } }); }
      catch (e) { if (/Guthaben/.test(e.message)) throw e; console.warn('[stimme] Musik:', e.message); }
      if (!t && db().fal?.key) {
        const prompt = [(profile?.musicStyle || 'modern instrumental background music'), 'instrumental only, no vocals, sits quietly under spoken voice'].join('. ');
        const f = await music.generate({ prompt, seconds: newDur + 1, profileId: profile?.id, label: 'stimme' });
        t = { file: f, kind: 'ai', name: path.basename(f), lufs: await music.measure(f) };
      }
      if (t) mus = { ...t, gain: music.levelDb(t, true) };
    }
    // Mischen: Originalton wird unter der Stimme leiser, Musik ebenso; Untertitel der Stimme (optional)
    step('Mischen', 75);
    fs.mkdirSync(TMP, { recursive: true });
    const tmp = path.join(TMP, `${id}-stimme.mp4`);
    const inputs = ['-i', file, ...clips.flatMap((c) => ['-i', c.file]), ...(mus ? ['-stream_loop', '-1', '-i', mus.file] : [])];
    const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
    let g = '';
    clips.forEach((c, i) => { const ms = Math.round(c.at * 1000); g += `[${i + 1}:a]${fmt},volume=${c.gain.toFixed(1)}dB,adelay=${ms}|${ms}[n${i}];`; });
    g += clips.length > 1 ? `${clips.map((_, i) => `[n${i}]`).join('')}amix=inputs=${clips.length}:normalize=0:duration=longest,apad[nar];` : '[n0]apad[nar];';
    // harte Schnitte: behaltene Abschnitte bildgenau auswählen (Bild und Ton), danach wie ein Video ohne Schnitte weiter
    let vIn = '0:v', aIn = '0:a:0';
    if (cuts.length) {
      const fps = await probeFps(file);
      const keep = []; let pos = 0;
      for (const c of cuts) { if (c.from > pos) keep.push([pos, c.from]); pos = c.to; }
      if (pos < duration) keep.push([pos, duration]);
      const expr = keep.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join('+');
      g += `[0:v]fps=${fps},select='${expr}',setpts=N/(${fps}*TB)[vcut];`;
      vIn = 'vcut';
      if (useOrig) { g += `[0:a:0]aselect='${expr}',asetpts=N/SR/TB[acut];`; aIn = 'acut'; }
    }
    const keys = 1 + (useOrig ? 1 : 0) + (mus ? 1 : 0);
    g += `[nar]asplit=${keys}${['[nk0]', '[nk1]', '[nk2]'].slice(0, keys).join('')};`;
    const mixIn = [];
    let k = 1;
    if (useOrig) { g += `[${aIn}]${fmt}${orig === 'leise' ? ',volume=-14dB' : ''}[orig];[orig][nk${k++}]sidechaincompress=threshold=0.015:ratio=8:attack=15:release=350:makeup=1[duck];`; mixIn.push('[duck]'); }
    mixIn.push('[nk0]');
    if (mus) {
      const mi = clips.length + 1;
      g += `[${mi}:a]${fmt},atrim=0:${(newDur + 0.5).toFixed(2)},volume=${mus.gain.toFixed(1)}dB,afade=t=in:d=1,afade=t=out:st=${Math.max(0, newDur - 2).toFixed(2)}:d=2[m0];`
        + `[m0][nk${k++}]sidechaincompress=threshold=0.015:ratio=6:attack=15:release=400:makeup=1[mus];`;
      mixIn.push('[mus]');
    }
    g += `${mixIn.join('')}amix=inputs=${mixIn.length}:normalize=0:duration=longest,alimiter=limit=0.95[aout]`;
    // Untertitel der Stimme (Wörter gleichmäßig über den Satz verteilt), im Stil des Videos
    const short = out.source?.kind === 'short' || (out.height > out.width);
    const withCaps = o.captions && short;
    let assFile = null;
    if (withCaps) {
      const words = clips.flatMap((c) => { const ws = c.text.split(/\s+/).filter(Boolean); const d = c.len / Math.max(1, ws.length); return ws.map((t, j) => ({ s: c.at + j * d, e: c.at + (j + 1) * d, t })); });
      assFile = path.join(TMP, `${id}-stimme.ass`);
      fs.writeFileSync(assFile, buildStyledAss(words, { style: out.edit?.style || 'klassik', color: cfg().captions?.color, posY: 0.7, width: out.width || 1080, height: out.height || 1920 }));
      g += `;[${vIn}]ass=${assFile}:fontsdir=${FONTS}[v]`;
    } else if (cuts.length) g += `;[${vIn}]null[v]`;
    const reencode = withCaps || cuts.length > 0;
    const script = path.join(TMP, `${id}-stimme.filter`);
    fs.writeFileSync(script, g);
    const run = (venc) => ffmpeg([...inputs, '-filter_complex_script', script, '-map', reencode ? '[v]' : '0:v:0', '-map', '[aout]', ...(reencode ? venc : ['-c:v', 'copy']),
      '-c:a', 'aac', '-b:a', '192k', '-t', newDur.toFixed(3), '-movflags', '+faststart', '-progress', 'pipe:1', '-y', tmp], progressFrom(newDur, (p) => step('Mischen', 75 + p * 0.22)));
    const r = reencode ? await gpu.encodeWithFallback(run, { hq: true }) : await run([]);
    for (const f of [script, assFile]) if (f) fs.rmSync(f, { force: true });
    if (r.code !== 0) { keepLog(out, 'Erzählstimme', r, g); throw new Error('Mischen: ' + lastError(r)); }
    const len = await probeVideoLen(tmp);
    if (len < 1) throw new Error('Gemischte Datei ist leer.');
    // Neue Fassung „… – mit Stimme“ neben dem Original (Original bleibt, wie bei Überarbeitungen)
    const raw = out.source?.rawId ? db().videos[out.source.rawId] : null;
    const base = path.parse(path.basename(out.file)).name;
    const v = narr.voice(o.voice);
    const nv = publish(tmp, `${base} – mit Stimme.mp4`, {
      title: out.title, description: out.description, tags: out.tags, category: out.category, tiktok: out.tiktok, note: `${out.note || ''} Erzählstimme: ${v.name} (${narr.PROVIDERS[v.provider].name}, fal.ai).`.trim(),
      source: out.source, edit: out.edit, music: out.music || (mus ? { kind: mus.kind, name: mus.name, mood: mus.mood || '' } : null), transcriptText: out.transcriptText || '',
      width: out.width, height: out.height, duration: len, ai: out.ai, viral: out.viral,
      revisionOf: out.id, revisionRoot: out.revisionRoot || out.id, revisionWish: 'Erzählstimme hinzugefügt' + (cuts.length ? ` + ${cuts.length} harte Schnitte` : ''),
      revisionChanges: [...(orig !== 'voll' ? [orig === 'aus' ? '🔇 Originalton entfernt' : '🔉 Originalton leiser'] : []), ...cuts.map((c) => `✂️ ${c.from.toFixed(1)}–${c.to.toFixed(1)} s raus${c.why ? ': ' + c.why : ''}`), ...clips.map((c) => `🎙️ ${c.at.toFixed(1)} s: „${c.text}“`)],
      narration: { voice: v.id, voiceName: v.name, provider: v.provider, style: o.style, at: new Date().toISOString(), dir: workDir,
        clips: clips.map(({ file: f, at, len: l, gain, text }) => ({ file: f, at, len: l, gain, text })),
        music: mus ? { file: mus.file, gain: mus.gain, name: mus.name } : null, chars: clips.reduce((x, c) => x + c.text.length, 0), cuts, orig },
    }, raw);
    if (!out.channel && profile?.id) { nv.channel = profile.id; nv.channelFrom = out.channelFrom || 'kanal'; }
    out.narr = { ...out.narr, state: 'done', step: '', progress: 100, newId: nv.id, doneAt: new Date().toISOString() };
    saveNow();
  } catch (e) {
    console.error('Erzählstimme', out?.file, lastStep, e.message);
    // Meldung mit dem Schritt, an dem es hing; rohe Zeitüberschreitung verständlich machen
    let msg = /aborted due to timeout|TimeoutError/i.test(e.message) ? 'Zeitüberschreitung – der Dienst hat zu lange nicht geantwortet. Bitte nochmal versuchen (schon fertige Sätze werden nicht neu bezahlt).' : e.message;
    if (e.retry) msg += ' – nach 3 Versuchen. Bitte später nochmal starten; schon fertige Sätze werden nicht neu bezahlt.';
    if (lastStep && !e.credit) msg = `${lastStep}: ${msg}`;
    if (out) { out.narr = { ...out.narr, state: 'error', error: msg, credit: !!e.credit, step: '' }; saveNow(); }
  } finally {
    for (const f of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) if (f.startsWith(`${id}-stimme`)) fs.rmSync(path.join(TMP, f), { force: true });
    runningLight = null;
    afterRun?.();
    next();
  }
}

// Rückweg: neues, fertig geschriebenes Video im Projektordner → ersetzt die Fassung in der Zentrale
const kdSeen = new Map();
export async function kdenliveTick() {
  const c = kd.cfg();
  for (const item of c.items) {
    const out = db().videos[item.outId];
    if (!out || out.missing) continue;
    const dir = path.join(lib.VIDEO_DIR, item.dir);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /\.mp4$/i.test(f) && !/^(stueck-\d+|teaser)\.mp4$/i.test(f)); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.mtimeMs <= Date.parse(item.at) || st.mtimeMs <= (item.importedMtime || 0)) continue;
      const sig = `${st.size}:${st.mtimeMs}`;
      if (kdSeen.get(full) !== sig || Date.now() - st.mtimeMs < 20_000) { kdSeen.set(full, sig); continue; }   // Kdenlive schreibt noch
      kdSeen.delete(full);
      if (rerenderable(out)) continue;
      const len = await probeVideoLen(full);
      if (len < 1) continue;
      try {
        replaceFile(out, full);
        out.duration = len;
        item.importedMtime = st.mtimeMs;
        out.kdenlive = { ...out.kdenlive, importedAt: new Date().toISOString(), importedFrom: f };
        out.editedIn = 'kdenlive';
        saveNow();
        console.log(`[kdenlive] ${out.file}: in Kdenlive gerenderte Fassung übernommen (${f})`);
      } catch (e) { console.error('[kdenlive] Übernehmen', full, e.message); }
      break;
    }
  }
}

// Eigenes fertiges Video ohne Schnitt-Plan: Bild spiegeln, Ton unverändert
async function runFlip(id) {
  const v = db().videos[id];
  running = 'flip-' + id;
  try {
    if (!v) return;
    const file = lib.fileOf(v);
    fs.mkdirSync(TMP, { recursive: true });
    const tmp = path.join(TMP, `${v.id}-flip${path.extname(v.file) || '.mp4'}`);
    v.rerender = { ...v.rerender, state: 'running', step: 'Spiegeln', progress: 0 }; save();
    const total = v.duration || 60;
    const r = await gpu.encodeWithFallback((venc) => ffmpeg(['-i', file, '-map', '0:v:0', '-map', '0:a?', '-vf', 'hflip', ...venc, '-c:a', 'copy',
      '-movflags', '+faststart', '-progress', 'pipe:1', '-y', tmp], progressFrom(total, (p) => { v.rerender.progress = Math.round(p); save(); })), { hq: true });
    if (r.code !== 0) throw new Error('Spiegeln: ' + lastError(r));
    replaceFile(v, tmp);
    v.mirror = !v.mirror;
    v.rerender = { ...v.rerender, state: 'done', step: '', progress: 100, doneAt: new Date().toISOString() };
    saveNow();
  } catch (e) {
    console.error('Spiegeln', v?.file, e);
    if (v) { v.rerender = { ...v.rerender, state: 'error', error: e.message, step: '' }; saveNow(); }
  } finally {
    for (const f of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) if (f.startsWith(`${id}-flip`)) fs.rmSync(path.join(TMP, f), { force: true });
    running = null;
    afterRun?.();
    next();
  }
}

// Kanal-Trailer laufen in derselben Warteschlange (nie zwei große ffmpeg-Aufträge gleichzeitig)
export function enqueueTrailer(id) { queue.push({ trailer: id }); next(); }
async function runTrailer(id) {
  running = 'trailer-' + id;
  try { await trailer.runJob(id); }
  finally { running = null; afterRun?.(); next(); }
}

let afterRun = null;
export function onDone(fn) { afterRun = fn; }

// ---------- Überarbeiten (ein Short wird nach Wunsch aus dem Rohvideo neu geschnitten) ----------
// Versionsnummer v2, v3 … bezogen auf die erste Fassung
function nextVersionName(out) {
  const rootId = out.revisionRoot || out.id;
  const root = db().videos[rootId] || out;
  root.revCount = (root.revCount || 1) + 1;
  const stem = path.basename(out.file, path.extname(out.file)).replace(/ v\d+$/, '');
  return { rootId, n: root.revCount, name: `${stem} v${root.revCount}.mp4` };
}

// Lang-/Kurzfassung nach Wunsch neu schneiden (Abschnitte, Teaser, Tempo, Musik)
async function reviseLongVersion(out, raw, wish, words, segs, profile, step) {
  const file = lib.fileOf(raw);
  const summary = out.source.kind === 'summary';
  step('Lautstärke messen');
  const { values: loud, fine, hasAudio } = await loudness(file, raw.duration);
  step('KI plant die neue Fassung');
  const r = await ai.reviseLong(raw, out, wish, segs, hasAudio ? loud : null, profile);
  // Abschnitte einrasten (ganze Sätze, Sprechpausen), danach überlappende zusammenführen
  const sents = bounds.numbered(segs);
  r.segments = r.segments.map(([a, b]) => { const x = bounds.snapRange(a, b, { sents, words, fine: hasAudio ? fine : null, dur: raw.duration, minLen: 2 }); return [x.start, x.end]; })
    .sort((p, q) => p[0] - q[0]).reduce((acc, x) => { const l = acc[acc.length - 1]; if (l && x[0] <= l[1] + 0.3) l[1] = Math.max(l[1], x[1]); else acc.push(x); return acc; }, []);
  if (r.teaser) { const t = bounds.snapHook({ mode: 'preview', at: r.teaser.at, len: r.teaser.len }, { words, fine: hasAudio ? fine : null }); r.teaser = { ...r.teaser, at: t.at, len: Math.min(9, t.len) }; }
  // Tempo innerhalb der Abschnitte
  let keep = [];
  for (const [a, b] of r.segments) keep.push(...(r.tempo !== 'aus' && hasAudio ? fx.tempoKeep(words, fine, a, b, r.tempo) : [[a, b]]));
  keep = keep.filter(([a, b]) => b - a >= 0.2);
  const main = keep.reduce((x, [a, b]) => x + b - a, 0);
  const seconds = main + (r.teaser ? r.teaser.len : 0);
  let track = null;
  if (r.music && profile?.music !== false && db().music?.enabled !== false) {
    step('Musik wählen');
    try { track = await music.trackFor({ profile, kind: 'long', seconds, idea: {} }); } catch (e) { out.revise.warning = 'Musik: ' + e.message; }
  }
  const tmp = path.join(TMP, `${raw.id}-rev-${out.id}.mp4`);
  const label = summary ? 'Kurzfassung neu schneiden' : 'Langfassung neu schneiden';
  const onP = (p) => step(label, p);
  step(label);
  const render = async (t) => {
    if (summary) {
      const reel = [...(r.teaser ? [{ start: r.teaser.at, end: r.teaser.at + r.teaser.len }] : []), ...keep.map(([a, b]) => ({ start: a, end: b }))];
      await renderSummary(raw, file, reel, hasAudio, tmp, onP, t, r.teaser?.text || '', r.teaser?.len || 0);
    } else await renderLong(raw, file, keep, hasAudio, tmp, onP, t, r.teaser);
  };
  try { await render(track); } catch (e) { if (!track) throw e; track = null; await render(null); }
  const { rootId, n, name } = nextVersionName(out);
  const how = [r.teaser ? `Teaser ${String(r.teaser.len).replace('.', ',')} s vorweg${r.teaser.text ? ` „${r.teaser.text}“` : ''}` : '',
    `${r.segments.length} Abschnitt${r.segments.length === 1 ? '' : 'e'}, neue Länge ${whisper.fmtTime(seconds)}${out.duration ? ` (vorher ${whisper.fmtTime(out.duration)})` : ''}`,
    r.tempo !== 'aus' ? `Tempo ${r.tempo}` : ''].filter(Boolean).join(' · ');
  const nv = publish(tmp, name, {
    source: { ...out.source, ...(summary ? { parts: keep } : { keep }), teaser: r.teaser, tempo: r.tempo },
    edit: { teaser: r.teaser, tempo: r.tempo, parts: keep.length, how },
    title: r.title || out.title, description: out.description, tags: out.tags, category: out.category, viral: out.viral,
    revisionOf: out.id, revisionRoot: rootId, revisionWish: wish, revisionChanges: r.changes,
    note: `Überarbeitung (v${n}) von „${out.file}“. Wunsch: ${wish}. KI: ${r.changes} ${how}.` + music.noteOf(track),
    music: track ? { kind: track.kind, name: track.name, mood: track.mood || '' } : null,
    transcriptText: segs ? r.segments.map(([a, b]) => whisper.textOf(segs, a, b)).join(' … ').slice(0, 20000) : '',
  }, { channel: out.channel || profile?.id, channelFrom: out.channelFrom || 'überarbeitung' });
  out.revise = { ...out.revise, state: 'done', step: '', progress: 100, doneAt: new Date().toISOString(), newId: nv.id, newFile: nv.file };
  saveNow();
}
export function revisable(out) {
  if (!['short', 'long', 'summary'].includes(out?.source?.kind)) return 'Überarbeiten geht bei Videos aus dem automatischen Schnitt (Shorts, Lang- und Kurzfassung).';
  const raw = db().videos[out.source.rawId];
  if (!raw || raw.missing) return 'Das Rohvideo ist nicht mehr da – ohne Rohvideo kann nicht neu geschnitten werden.';
  if (!ai.canAsk('ueberarbeiten')) return 'Für die Überarbeitung ist keine KI erreichbar (Claude-Schlüssel oder lokale KI, Einstellungen).';
  return '';
}
// Viral-Tipps (Einstieg/Schnitt) als Überarbeitungswunsch
export function tipsWish(v) {
  const x = v.viral || {};
  const parts = [x.hook && 'Einstieg: ' + x.hook, x.edit && 'Schnitt: ' + x.edit, !x.hook && !x.edit && x.tip ? x.tip : '',
    v.qc && !v.qc.ok && v.qc.fixWish ? 'Prüfung: ' + v.qc.fixWish : ''].filter(Boolean);
  return parts.length ? 'Viral-Tipps umsetzen – ' + parts.join(' · ') : '';
}
// Nach dem Claude-Vorschlag: Tipps einmal automatisch umsetzen (nicht bei Fassungen, die selbst schon Überarbeitungen sind)
export function autoApplyTips(v) {
  if (db().ai.autoTips === false || v.tipsApplied || v.revisionOf || v.folder !== 'geschnitten') return;
  const qcBad = v.qc && v.qc.ok === false && v.qc.fixWish;
  // Shorts mit KI-Regie sind vor dem Rechnen geprüft → automatisch nur noch bei echten Mängeln aus der Prüfung (sonst entstünde jede Fassung doppelt)
  const directed = !!v.edit?.regie;
  if (!qcBad && (directed || !v.viral?.score || v.viral.score >= 9)) return;
  const wish = directed ? 'Mängel aus der Prüfung beheben – ' + v.qc.fixWish : tipsWish(v);
  if (!wish || revisable(v)) return;
  if (['queued', 'running'].includes(v.revise?.state)) return;
  v.tipsApplied = new Date().toISOString();
  enqueueRevision(v, wish, { auto: true });
}
// Doppelte in der Freigabe: je Fassungskette (revisionRoot) bleibt die neueste; ältere, die noch in „geschnitten“ liegen → Liste
export function duplicates() {
  const vids = Object.values(db().videos).filter((v) => v.folder === 'geschnitten' && !v.missing);
  const byRoot = new Map();
  for (const v of vids) {
    const root = v.revisionRoot || v.id;
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(v);
  }
  const out = [];
  for (const list of byRoot.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const newer = list[0];
    // schon hochgeladene Fassungen bleiben (Zahlen/Verknüpfung), ebenso alles, was gerade läuft
    const busy = (v) => ['done', 'uploading', 'queued', 'processing'].includes(v.yt?.state) || ['done', 'uploading', 'queued', 'processing'].includes(v.tt?.state) || v.li?.state === 'done';
    for (const old of list.slice(1)) if (!busy(old)) out.push({ old, newer });
  }
  return out;
}
export function enqueueRevision(out, wish, { auto = false } = {}) {
  const why = revisable(out);
  if (why) throw new Error(why);
  if (['queued', 'running'].includes(out.revise?.state)) throw new Error('Wird schon überarbeitet.');
  out.revise = { state: 'queued', wish: String(wish).slice(0, 500), at: new Date().toISOString(), step: '', progress: 0 };
  queue.push({ revise: out.id, wish: out.revise.wish, auto });
  save();
  next();
}
// Automatische Überarbeitung: nur die bessere Fassung bleibt in der Freigabe, die andere geht in den Papierkorb (wiederherstellbar)
function keepBetter(out, nv) {
  const rank = (x) => (x.qc?.ok === false ? 0 : 100) + (x.qc?.score || 5);
  const [keep, drop] = rank(nv) >= rank(out) ? [nv, out] : [out, nv];
  if (drop.folder !== 'geschnitten' || drop.yt?.state || drop.tt?.state) return null;
  const from = drop.folder;
  lib.moveVideo(drop, 'papierkorb');
  drop.trash = { from, at: new Date().toISOString(), reason: `automatisch: „${keep.file}“ ist die bessere Fassung` };
  return keep;
}
async function runRevision({ revise: outId, wish, auto }) {
  const out = db().videos[outId];
  const raw = out && db().videos[out.source?.rawId];
  running = 'rev-' + outId;
  try {
    if (!out) return;
    const step = (s, progress = 0) => { out.revise = { ...out.revise, state: 'running', step: s, progress: Math.round(progress) }; save(); };
    const why = revisable(out);
    if (why) throw new Error(why);
    const c = cfg();
    const file = lib.fileOf(raw);
    fs.mkdirSync(TMP, { recursive: true });
    let words = whisper.loadWords(raw);
    if (!words && c.whisper.enabled) {
      step('Sprache erkennen');
      try { words = await whisper.transcribe(file, raw.id, (p, eng) => step('Sprache erkennen' + (eng ? ' – ' + eng : ''), p)); whisper.saveTranscript(raw, words); }
      catch { words = null; }
    }
    const segs = words ? whisper.sentences(words) : null;
    const profile = profiles.effective(out);
    const pro = profiles.isPro(profile);
    if (out.source.kind !== 'short') return await reviseLongVersion(out, raw, wish, words, segs, profile, step);
    const lim = { minLen: Math.min(c.shortMin || 30, 15), maxLen: Math.max(c.shortMax || 45, 60) };
    // Lautheit + Stimme im Bereich, den Claude wählen darf (±120 s) → Tonfall je Satz und sauberes Einrasten
    step('Lautstärke messen');
    const win = { from: Math.max(0, out.source.start - 130), span: out.source.end - out.source.start + 260 };
    const { fine, hasAudio } = await loudness(file, raw.duration, win);
    let vFine = null;
    const vIdx = hasAudio ? signals.voiceIndex(await signals.audioTracks(file)) : null;
    if (vIdx != null) { const r = await loudness(file, raw.duration, win, vIdx); if (signals.voiceUsable(r.values.slice(Math.floor(win.from)))) vFine = r.fine; }
    const sents = bounds.numbered(segs);
    const sentsA = signals.annotate(sents, signals.prosody(sents.filter((x) => x.e > win.from && x.s < win.from + win.span), words, vFine || (hasAudio ? fine : null), words?.events || whisper.loadEvents(raw)));
    step('KI plant die neue Fassung');
    const r = await ai.reviseShort(raw, out, wish, segs, profile, { ...lim, sents: sentsA });
    // Grenzen einrasten (ganze Sätze, Sprechpausen)
    const snap = bounds.snapRange(r.start, r.end, { sents, words, fine: hasAudio ? fine : null, dur: raw.duration, ...lim });
    r.start = snap.start; r.end = snap.end;
    let style = profile?.hookStyle || (pro ? 'cold' : 'auto');
    if (style === 'off' && /hook|anfang|einstieg/i.test(wish)) style = 'auto';
    const s = { start: r.start, end: r.end, hook: bounds.snapHook(fx.cleanHook(r.hook, r.start, r.end, style, pro), { words, fine: hasAudio ? fine : null }) };
    s.parts = fx.buildParts({ start: s.start, end: s.end, hook: s.hook, words, fine: hasAudio ? fine : null, tempo: r.tempo });
    s.fx = r.fx; s.fxLevel = r.fxLevel;
    Object.assign(s, textLook(profile, r.text, pro));
    emphFx(s, words);
    step('Effekte vorbereiten');
    const fxHow = await prepareFx(s, profile, (m) => { out.revise.warning = m; });
    s.layoutRaw = r.layoutRaw;
    if (!pro) { step('Bildaufbau'); s.layout = await resolveLayout(raw, file, s); }
    const seconds = fx.totalLen(s.parts);
    let track = null;
    if (r.music && profile?.music !== false && db().music?.enabled !== false) {
      step('Musik wählen');
      try { track = await music.trackFor({ profile, kind: 'short', seconds, idea: { mood: out.music?.mood } }); }
      catch (e) { out.revise.warning = 'Musik: ' + e.message; }
    }
    const tmp = path.join(TMP, `${raw.id}-rev-${out.id}.mp4`);
    const onP = (p) => step('Neu schneiden', p);
    step('Neu schneiden');
    try { await renderShort(raw, file, s, hasAudio, tmp, onP, words, track, pro); }
    catch (e) { if (!track) throw e; track = null; await renderShort(raw, file, s, hasAudio, tmp, onP, words, null, pro); }
    // Versionsnummer: v2, v3 … bezogen auf die erste Fassung
    const { rootId, n, name } = nextVersionName(out);
    const layoutHow = s.layout && raw.width > raw.height ? layout.describe(s.layout, s.events.filter((e) => e.kind === 'cam').length) + (s.camHow ? ` (Facecam: ${s.camHow})` : '') : '';
    const how = [fx.describe(s.hook, r.tempo, s.parts, s.start, s.end), fxHow, layoutHow].filter(Boolean).join(' · ');
    const nv = publish(tmp, name, {
      source: { ...out.source, start: s.start, end: s.end, hook: s.hook || null, tempo: r.tempo, fx: s.fx || [], layout: s.layout || null, emph: s.emph || [] },
      edit: { hook: s.hook || null, tempo: r.tempo, parts: s.parts.length, how, fxHow, fxLevel: s.fxLevel, layout: s.layout || null, style: s.style, hookLook: s.hookLook },
      title: r.title || out.title, description: out.description, tags: out.tags, category: out.category,
      viral: r.viral ? { score: r.viral, why: r.viralWhy, tip: r.viralTip, by: 'Überarbeitung' } : out.viral,
      revisionOf: out.id, revisionRoot: rootId, revisionWish: wish, revisionChanges: r.changes,
      note: `Überarbeitung (v${n}) von „${out.file}“. Wunsch: ${wish}. KI: ${r.changes}` + (how ? ' ' + how + '.' : '') + music.noteOf(track),
      music: track ? { kind: track.kind, name: track.name, mood: track.mood || '' } : null,
      transcriptText: segs ? whisper.textOf(segs, s.start, s.end) : '',
    }, { channel: out.channel || profile?.id, channelFrom: out.channelFrom || 'überarbeitung' });
    step('Prüfen');
    await checkRender(nv, { duration: seconds, hook: s.hook, layoutHow, fxHow, title: nv.title, freezes: s.events.filter((e) => e.kind === 'freeze').length });
    out.revise = { ...out.revise, state: 'done', step: '', progress: 100, doneAt: new Date().toISOString(), newId: nv.id, newFile: nv.file };
    if (auto) { try { const k = keepBetter(out, nv); if (k) out.revise.kept = k.id; } catch (e) { console.warn('[fassung]', e.message); } }
    saveNow();
  } catch (e) {
    console.error('Überarbeitung', out?.file, e);
    if (out) { out.revise = { ...out.revise, state: 'error', error: e.message, step: '' }; saveNow(); }
  } finally {
    for (const f of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) if (raw && f.startsWith(`${raw.id}-rev-${outId}`)) fs.rmSync(path.join(TMP, f), { force: true });
    running = null;
    afterRun?.();
    next();
  }
}

// neue Rohaufnahmen automatisch schneiden (jede nur einmal)
export function autoQueue() {
  if (!cfg().auto) return;
  for (const v of Object.values(db().videos)) {
    if (lib.INBOXES.includes(v.folder) && !v.missing && v.duration != null && v.duration > 0 && !v.cut) enqueue(v);
  }
}

export function init() {
  music.ensureDirs();
  gpu.check().then((g) => console.log('Grafikkarte:', g.nvenc ? 'NVENC aktiv' : 'nicht genutzt (' + g.error + ')'));
  for (const v of Object.values(db().videos)) {
    if (['queued', 'running'].includes(v.cut?.state)) { v.cut = { ...v.cut, state: 'queued' }; queue.push(v.id); }
    if (['queued', 'running'].includes(v.revise?.state)) v.revise = { ...v.revise, state: 'error', error: 'Durch Neustart unterbrochen – bitte erneut anstoßen.' };
  }
  setTimeout(next, 5000);
}
