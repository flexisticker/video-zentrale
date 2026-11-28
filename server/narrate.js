// Erzählstimme: kurze, fragende Sätze einer KI-Stimme (über fal) in die Sprechpausen eines fertigen Videos.
// Text schreibt die KI (ai.narrationScript), die Stimme kommt von ElevenLabs v4 bzw. MiniMax Speech über fal.
// Zu jeder erzeugten Datei liegt ein Nachweis (.txt: Modell, Stimme, Text, Zeit) daneben – Regel „gewerblich nutzbar“.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, saveNow, DATA_DIR } from './store.js';
import * as credits from './credits.js';

const FAL = process.env.FAL_BASE || 'https://fal.run';
export const DIR = path.join(DATA_DIR, 'stimme');

// Anbieter und Stimmen (Namen wie bei fal; Preise laut fal am 28.11.2026)
export const PROVIDERS = {
  eleven: { name: 'ElevenLabs v4', model: 'elevenlabs/tts/eleven-v4', perK: 0.08 },
  minimax: { name: 'MiniMax Speech 2.8 HD', model: 'fal-ai/minimax/speech-2.8-hd', perK: 0.10 },
};
export const VOICES = [
  ...['Laura', 'Sarah', 'Alice', 'Lily', 'Jessica', 'Charlotte', 'Matilda', 'Aria'].map((n) => ({ id: 'eleven:' + n, provider: 'eleven', voice: n, name: n, gender: 'w' })),
  ...['Liam', 'George', 'Roger', 'Will', 'Eric', 'Brian', 'Daniel', 'Callum', 'Chris', 'Charlie'].map((n) => ({ id: 'eleven:' + n, provider: 'eleven', voice: n, name: n, gender: 'm' })),
  ...[['Calm_Woman', 'Ruhige Frau'], ['Wise_Woman', 'Erfahrene Frau'], ['Lively_Girl', 'Lebhafte Frau'], ['Inspirational_girl', 'Begeisterte Frau'], ['Exuberant_Girl', 'Überschwängliche Frau']]
    .map(([v, n]) => ({ id: 'minimax:' + v, provider: 'minimax', voice: v, name: n, gender: 'w' })),
  ...[['Casual_Guy', 'Lockerer Mann'], ['Deep_Voice_Man', 'Tiefe Männerstimme'], ['Patient_Man', 'Ruhiger Mann'], ['Determined_Man', 'Entschlossener Mann']]
    .map(([v, n]) => ({ id: 'minimax:' + v, provider: 'minimax', voice: v, name: n, gender: 'm' })),
];
export const STYLES = { erzaehler: 'erzählend (beschreibt, was passiert, + Fragen)', fragend: 'fragend & mitreißend', witzig: 'witzig & frech', ruhig: 'ruhig & erklärend' };
export const ORIG = { voll: 'voll (unter der Stimme leiser)', leise: 'leise (−14 dB, z. B. Lärm/Kinder im Hintergrund)', aus: 'aus (nur Stimme + Musik)' };
export const AMOUNTS = { wenig: 'nur Anfang + Ende', mittel: 'Anfang, ab und zu, Ende', viel: 'oft (in fast jeder Pause)', durchgehend: 'fast durchgehend (am besten mit Originalton aus)' };
// Stimmung je Satz → ElevenLabs-Audio-Tag bzw. MiniMax-Emotion
export const MOODS = { neugierig: ['curious', 'neutral'], aufgeregt: ['excited', 'happy'], lachend: ['laughing', 'happy'], ueberrascht: ['surprised', 'surprised'],
  ruhig: ['calm', 'neutral'], fluesternd: ['whispering', 'neutral'] };

const fal = () => db().fal || {};
export const voice = (id) => VOICES.find((v) => v.id === id) || VOICES[0];

// Kanal-Vorgaben (Profilfelder narr*)
export function defaultsFor(profile) {
  return {
    voice: voice(profile?.narrVoice).id,
    style: STYLES[profile?.narrStyle] ? profile.narrStyle : 'fragend',
    amount: AMOUNTS[profile?.narrAmount] ? profile.narrAmount : 'mittel',
    music: profile?.narrMusic !== false,
    captions: profile?.narrCaptions !== false,
    cuts: profile?.narrCuts !== false,
    orig: ORIG[profile?.narrOrig] ? profile.narrOrig : 'voll',
    name: profile?.narrName || '',
    company: profile?.narrCompany || '',
    context: profile?.narrContext || '',
    auto: !!profile?.narrAuto,
  };
}

export const estimateCost = (chars, voiceId) => Math.round((chars / 1000) * PROVIDERS[voice(voiceId).provider].perK * 10000) / 10000;

const TIMEOUT = Number(process.env.NARR_TIMEOUT_S || 300) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const netErr = (e) => Object.assign(new Error(e.name === 'TimeoutError' || /aborted due to timeout/i.test(e.message)
  ? 'fal.ai hat zu lange nicht geantwortet (Zeitüberschreitung)' : 'fal.ai nicht erreichbar: ' + e.message), { retry: true });

async function falPost(model, body) {
  if (!fal().key) throw new Error('fal.ai-Schlüssel fehlt (Einstellungen → Titelbilder & Fotos).');
  let r, j;
  try {
    r = await fetch(`${FAL}/${model}`, { method: 'POST', headers: { Authorization: 'Key ' + fal().key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT) });
    j = await r.json().catch((e) => { if (e.name === 'TimeoutError') throw e; return {}; });
  } catch (e) { throw netErr(e); }
  if (r.status >= 500 || r.status === 429) throw Object.assign(new Error(`fal.ai ist gerade überlastet (${r.status})`), { retry: true });
  // Guthaben leer / Konto gesperrt → Warnung oben in der Zentrale + klare Meldung
  { const fe = credits.falError(r.status, j); if (fe) throw Object.assign(new Error(fe), { credit: true }); }
  if (!r.ok) throw new Error('fal.ai-Stimme: ' + (j.detail?.[0]?.msg || (typeof j.detail === 'string' ? j.detail : '') || j.error || 'Fehler ' + r.status));
  return j;
}

// Einen Satz sprechen lassen → MP3-Datei (mit Nachweis daneben). Bis zu 3 Versuche bei Zeitüberschreitung/Netzfehler;
// fertige Sätze liegen im Zwischenspeicher (gleicher Text + Stimme + Stimmung = kein neuer Aufruf, kostet nichts).
export async function speak(args) {
  const v = voice(args.voiceId);
  const key = crypto.createHash('sha1').update([v.id, args.mood || 'neugierig', String(args.text || '').trim()].join('|')).digest('hex').slice(0, 20);
  const cache = path.join(DIR, 'cache', key + '.mp3');
  if (fs.existsSync(cache) && fs.statSync(cache).size > 1000) {
    fs.mkdirSync(path.dirname(args.file), { recursive: true });
    fs.copyFileSync(cache, args.file);
    if (fs.existsSync(cache.replace(/\.mp3$/, '.txt'))) fs.copyFileSync(cache.replace(/\.mp3$/, '.txt'), args.file.replace(/\.[^.]+$/, '.txt'));
    return args.file;
  }
  for (let n = 1; ; n++) {
    try {
      await speakOnce(args);
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.copyFileSync(args.file, cache);
      fs.copyFileSync(args.file.replace(/\.[^.]+$/, '.txt'), cache.replace(/\.mp3$/, '.txt'));
      return args.file;
    } catch (e) {
      if (!e.retry || n >= 3) throw e;
      console.warn(`[stimme] Versuch ${n} fehlgeschlagen (${e.message}) – nochmal`);
      await sleep(n * 5000);
    }
  }
}

async function speakOnce({ text, voiceId, mood = 'neugierig', file }) {
  const v = voice(voiceId);
  const P = PROVIDERS[v.provider];
  const [tag, emotion] = MOODS[mood] || MOODS.neugierig;
  const clean = String(text || '').replace(/[[\]<>]/g, '').trim().slice(0, 600);
  if (!clean) throw new Error('Leerer Satz.');
  const j = v.provider === 'eleven'
    ? await falPost(P.model, { text: `[${tag}] ${clean}`, voice: v.voice, language_code: 'de', output_format: 'mp3_44100_128', stability: 0.45 })
    : await falPost(P.model, { prompt: clean, output_format: 'url', language_boost: 'German', voice_setting: { voice_id: v.voice, speed: 1, vol: 1, pitch: 0, emotion } });
  const url = j.audio?.url;
  if (!url) throw new Error('fal.ai-Stimme: keine Audiodatei erhalten.');
  let buf;
  try {
    const a = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!a.ok) throw Object.assign(new Error('fal.ai-Stimme: Ergebnis nicht abrufbar (' + a.status + ').'), { retry: true });
    buf = Buffer.from(await a.arrayBuffer());
  } catch (e) { throw e.retry ? e : netErr(e); }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  fs.writeFileSync(file.replace(/\.[^.]+$/, '.txt'), [`Modell: ${P.model} (fal.ai)`, `Stimme: ${v.voice}`, `Erzeugt: ${new Date().toISOString()}`,
    `Text: ${clean}`, `Quelle: ${url}`].join('\n') + '\n');
  const c = (db().narrate ||= {});
  c.chars = (c.chars || 0) + clean.length;
  c.spent = Math.round(((c.spent || 0) + (clean.length / 1000) * P.perK) * 10000) / 10000;
  saveNow();
  return file;
}

// Hörprobe je Stimme (einmal erzeugt, dann aus dem Zwischenspeicher)
export const PREVIEW_TEXT = 'Was glaubt ihr – schafft er das? Okay … das hat keiner kommen sehen! Hättet ihr anders gespielt? Schreibt\'s in die Kommentare!';
export async function preview(voiceId) {
  const v = voice(voiceId);
  const file = path.join(DIR, 'proben', v.id.replace(/[^a-z0-9_-]/gi, '_') + '.mp3');
  if (!fs.existsSync(file)) await speak({ text: PREVIEW_TEXT, voiceId: v.id, mood: 'neugierig', file });
  return file;
}

export function publicInfo() {
  const c = db().narrate || {};
  return { voices: VOICES.map(({ id, name, gender, provider }) => ({ id, name, gender, provider: PROVIDERS[provider].name })),
    styles: STYLES, amounts: AMOUNTS, orig: ORIG, spent: c.spent || 0, chars: c.chars || 0, hasKey: !!fal().key,
    prices: Object.fromEntries(Object.entries(PROVIDERS).map(([k, p]) => [k, { name: p.name, perK: p.perK }])) };
}
