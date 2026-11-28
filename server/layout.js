// Bildaufbau für Shorts (9:16) aus Querformat – wie StreamLadder:
//   cam   = Facecam oben, Spiel darunter (Ausschnitt um die Action)
//   crop  = 9:16-Ausschnitt um die Action (focus = waagerechte Mitte 0–1)
//   blur  = ganzes Bild in der Mitte, unscharfer Hintergrund (Übersicht, Text, Karten, 3D-Drucker)
// Reaktionen (fx „cam“): Facecam für ~1,6 s groß (quadratisch oben), danach zurück.
// Alle Maße werden hier in Pixeln ausgerechnet – ffmpeg bekommt feste Zahlen.

const even = (x) => Math.max(2, Math.round(x / 2) * 2);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const evenPos = (x) => Math.max(0, Math.round(x / 2) * 2);   // Lage darf 0 sein (even() gibt mindestens 2)
const SC = 'flags=lanczos';

export const MODES = ['cam', 'crop', 'blur'];

// Claudes Angaben (Prozent) bzw. Einstellung → { mode, cam: {x,y,w,h} (0–1) | null, focus }
export function normalize(l, fallbackCam = null) {
  const pct = (x) => clamp(Number(x) / 100, 0, 1);
  let cam = null;
  if (l && Number(l.camW) > 3 && Number(l.camH) > 3) {
    const x = pct(l.camX), y = pct(l.camY), w = pct(l.camW), h = pct(l.camH);
    if (x + w <= 1.02 && y + h <= 1.02) cam = { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
  }
  if (!cam && fallbackCam) cam = fallbackCam;
  let mode = MODES.includes(l?.mode) ? l.mode : cam ? 'cam' : 'crop';
  if (mode === 'cam' && !cam) mode = 'crop';
  const focus = Number.isFinite(Number(l?.focus)) ? pct(l.focus) : 0.5;
  return { mode, cam, focus };
}

// Ausschnitt mit Seitenverhältnis ar (Breite/Höhe) so groß wie möglich, waagerecht um fx (0–1) – innerhalb der Quelle
function cropRect(srcW, srcH, ar, fx = 0.5, region = null) {
  const R = region || { x: 0, y: 0, w: srcW, h: srcH };
  let w = R.h * ar, h = R.h;
  if (w > R.w) { w = R.w; h = R.w / ar; }
  w = even(w); h = even(h);
  const x = evenPos(clamp(R.x + fx * R.w - w / 2, R.x, R.x + R.w - w));
  const y = evenPos(clamp(R.y + (R.h - h) / 2, R.y, R.y + R.h - h));
  return { x, y, w, h };
}
const cropBox = (...a) => { const r = cropRect(...a); return `crop=${r.w}:${r.h}:${r.x}:${r.y}`; };

// Facecam-Ausschnitt mit Seitenverhältnis ar (Mitte der Facecam bleibt Mitte)
function camRect(srcW, srcH, cam, ar) {
  const cx = (cam.x + cam.w / 2) * srcW, cy = (cam.y + cam.h / 2) * srcH;
  let w = cam.w * srcW, h = cam.h * srcH;
  if (w / h > ar) w = h * ar; else h = w / ar;
  w = even(w); h = even(h);
  return { x: evenPos(clamp(cx - w / 2, 0, srcW - w)), y: evenPos(clamp(cy - h / 2, 0, srcH - h)), w, h };
}
const camBox = (...a) => { const r = camRect(...a); return `crop=${r.w}:${r.h}:${r.x}:${r.y}`; };

// Dieselben Ausschnitte als Zahlen (für das Kdenlive-Projekt): Liste von Ebenen, unten zuerst –
// { role: 'game'|'cam'|'bg'|'fg', src: {x,y,w,h} (Quell-Pixel) | null (ganzes Bild), dst: {x,y,w,h} (Pixel im 9:16-Bild), cover, blur }
export function geometry({ srcW, srcH, layout, W = 1080, H = 1920 }) {
  const L = layout || { mode: 'crop', focus: 0.5 };
  if (L.mode === 'cam' && L.cam) {
    const camAr = clamp((L.cam.w * srcW) / (L.cam.h * srcH), 4 / 3, 16 / 9);
    const th = even(W / camAr), bh = H - th;
    return { seam: th, layers: [
      { role: 'game', src: cropRect(srcW, srcH, W / bh, L.focus), dst: { x: 0, y: th, w: W, h: bh } },
      { role: 'cam', src: camRect(srcW, srcH, L.cam, W / th), dst: { x: 0, y: 0, w: W, h: th } },
    ] };
  }
  if (L.mode === 'blur') {
    const s = Math.max(W / srcW, H / srcH), fh = Math.round(srcH * W / srcW);
    return { seam: 0, layers: [
      { role: 'bg', src: null, dst: { x: Math.round((W - srcW * s) / 2), y: Math.round((H - srcH * s) / 2), w: Math.round(srcW * s), h: Math.round(srcH * s) }, cover: true, blur: true },
      { role: 'fg', src: null, dst: { x: 0, y: Math.round((H - fh) / 2), w: W, h: fh } },
    ] };
  }
  return { seam: 0, layers: [{ role: 'game', src: cropRect(srcW, srcH, W / H, L.focus), dst: { x: 0, y: 0, w: W, h: H } }] };
}

// → { graph, seam (Pixel: Unterkante Facecam, 0 ohne), mode }
// reactions: [{ t, dur }] Zeiten im fertigen Short
// prefix: eigene Namen für die inneren Zwischenschritte (wenn zwei Bildaufbauten in einem Filter stecken)
export function graph(input, output, opts) {
  const g = graph0(input, output, opts);
  if (!opts.prefix) return g;
  return { ...g, graph: g.graph.replace(/\[(m0|ma|mb|top|bot|bg|fg|r0|ra|rb|rt|rbt|big|norm)\]/g, `[${opts.prefix}$1]`) };
}
function graph0(input, output, { srcW, srcH, layout, reactions = [], W = 1080, H = 1920 }) {
  const L = layout || { mode: 'crop', focus: 0.5 };
  if (!srcW || !srcH) return { graph: `[${input}]crop=trunc(ih*9/16/2)*2:ih,scale=${W}:${H}:${SC},setsar=1[${output}]`, seam: 0, mode: 'crop' };
  const reacts = L.cam ? reactions.filter((r) => Number.isFinite(r.t)) : [];
  const parts = [];
  let main = '', seam = 0;
  const gameAr = (h) => W / h;
  if (L.mode === 'cam' && L.cam) {
    // Facecam oben im eigenen Seitenverhältnis (zwischen 16:9 und 4:3 → 608–810 px hoch), Spiel darunter
    const camAr = clamp((L.cam.w * srcW) / (L.cam.h * srcH), 4 / 3, 16 / 9);
    const th = even(W / camAr);
    seam = th;
    const bh = H - th;
    main = `[m0]split[ma][mb];[ma]${camBox(srcW, srcH, L.cam, W / th)},scale=${W}:${th}:${SC}[top];`
      + `[mb]${cropBox(srcW, srcH, gameAr(bh), L.focus)},scale=${W}:${bh}:${SC}[bot];[top][bot]vstack,setsar=1`;
  } else if (L.mode === 'blur') {
    main = `[m0]split[ma][mb];[ma]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=22:2,eq=brightness=-0.07:saturation=1.1[bg];`
      + `[mb]scale=${W}:-2:${SC}[fg];[bg][fg]overlay=0:(H-h)/2,setsar=1`;
  } else {
    main = `[m0]${cropBox(srcW, srcH, W / H, L.focus)},scale=${W}:${H}:${SC},setsar=1`;
  }
  if (!reacts.length) return { graph: `[${input}]null[m0];${main}[${output}]`, seam, mode: L.mode };
  // Reaktion groß: quadratische Facecam oben (1080 × 1080), Spiel darunter, für die Dauer der Reaktion drübergelegt
  const sq = W, rest = H - sq;
  const big = `[r0]split[ra][rb];[ra]${camBox(srcW, srcH, L.cam, 1)},scale=${sq}:${sq}:${SC},unsharp=5:5:0.6[rt];`
    + `[rb]${cropBox(srcW, srcH, W / rest, L.focus)},scale=${W}:${rest}:${SC}[rbt];[rt][rbt]vstack,setsar=1[big]`;
  const en = reacts.map((r) => `between(t,${r.t.toFixed(2)},${(r.t + (r.dur || 1.6)).toFixed(2)})`).join('+');
  parts.push(`[${input}]split[m0][r0]`, main + '[norm]', big, `[norm][big]overlay=0:0:enable='${en}'[${output}]`);
  return { graph: parts.join(';'), seam, mode: L.mode };
}

// Bildaufbau zu einer gespiegelten Quelle: Facecam und Fokus wandern auf die andere Seite
export function mirrorLayout(L) {
  if (!L) return L;
  const m = (c) => (c ? { ...c, x: clamp(1 - c.x - c.w, 0, 1) } : c);
  return { ...L, cam: m(L.cam), cam2: m(L.cam2), focus: Number.isFinite(L.focus) ? 1 - L.focus : L.focus };
}

export function describe(L, reactions = 0) {
  const m = { cam: 'Facecam oben + Spiel', crop: 'Ausschnitt um die Action', blur: 'ganzes Bild + Blur-Hintergrund' }[L?.mode] || '';
  return m ? `Bild: ${m}${L.cam2 ? ', Facecam wechselt die Position' : ''}${reactions ? `, ${reactions}× Reaktion groß` : ''}` : '';
}
