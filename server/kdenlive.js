// Kdenlive-Projekte erzeugen (MLT-XML im Kdenlive-Dokumentformat 1.04, das jedes neuere Kdenlive beim Öffnen hochstuft).
// Die Zentrale beschreibt nur Spuren, Clips und Effekte; hier entsteht daraus die Datei.
// Pfade: im Container /videos/…, am PC so, wie Windows die Unraid-Freigabe sieht (Einstellung „Pfad am PC“).
import path from 'node:path';
import crypto from 'node:crypto';
import { db, save } from './store.js';
import { VIDEO_DIR } from './library.js';

export const FOLDER = 'kdenlive';   // Projekte liegen unter /videos/kdenlive/<Name>/

export function cfg() {
  const c = (db().kdenlive ||= {});
  if (typeof c.pcRoot !== 'string') c.pcRoot = '\\\\PowerServer\\videos';
  if (!Array.isArray(c.items)) c.items = [];
  return c;
}

export function configure(b = {}) {
  const c = cfg();
  if (typeof b.pcRoot === 'string') c.pcRoot = b.pcRoot.trim().replace(/[\\/]+$/, '').slice(0, 300);
  save();
  return publicCfg();
}
export const publicCfg = () => { const c = cfg(); return { pcRoot: c.pcRoot }; };

// Container-Pfad → Pfad, wie Kdenlive am PC ihn öffnet („\\PowerServer\videos“ → „//PowerServer/videos/…“, „V:“ → „V:/…“)
export function pcPath(file, root = cfg().pcRoot) {
  const rel = path.relative(VIDEO_DIR, file).split(path.sep).join('/');
  if (rel.startsWith('..')) throw new Error('Datei liegt nicht in der Video-Freigabe: ' + file);
  const base = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return base ? `${base}/${rel}` : file;
}
// Anzeige für Windows (Explorer): Backslashes
export const winPath = (p) => (/^(\/\/|[A-Za-z]:)/.test(p) ? p.replace(/\//g, '\\') : p);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const prop = (k, v, ind = '  ') => `${ind}<property name="${esc(k)}">${esc(v)}</property>\n`;
const num = (x, d = 3) => String(Math.round(x * 10 ** d) / 10 ** d);

// Effekte (wie Kdenlive sie selbst speichert)
export const fx = {
  // ganzes Quellbild nach rect (x y b h in Projekt-Pixeln), Seitenverhältnis bleibt
  transform: (r) => ({ service: 'qtblend', id: 'qtblend', props: { rect: `${num(r.x)} ${num(r.y)} ${num(r.w)} ${num(r.h)} 1`, rotation: 0, compositing: 0, distort: 0, rotate_center: 1 } }),
  // alles außerhalb von rect durchsichtig
  crop: (r) => ({ service: 'qtcrop', id: 'qtcrop', props: { rect: `${num(r.x)} ${num(r.y)} ${num(r.w)} ${num(r.h)} 1`, circle: 0, color: '#00000000', radius: 0 } }),
  mirror: () => ({ service: 'avfilter.hflip', id: 'avfilter.hflip', props: {} }),
  blur: (r = 22) => ({ service: 'avfilter.boxblur', id: 'avfilter.boxblur', props: { 'av.luma_radius': r, 'av.luma_power': 2, 'av.chroma_radius': r, 'av.chroma_power': 2 } }),
  darken: () => ({ service: 'avfilter.eq', id: 'avfilter.eq', props: { 'av.brightness': -0.07, 'av.saturation': 1.1 } }),
  volume: (db) => ({ service: 'volume', id: 'volume', props: { level: num(db, 1) } }),
};

// Ausschnitt src (Quell-Pixel) nach dst (Projekt-Pixel): Bild skalieren/verschieben + Rand abschneiden
export function placeRegion(srcW, srcH, src, dst, frameW, frameH) {
  const out = [];
  if (!src) {
    out.push(fx.transform({ x: dst.x, y: dst.y, w: dst.w, h: dst.h }));
  } else {
    const s = dst.w / src.w;
    out.push(fx.transform({ x: dst.x - src.x * s, y: dst.y - src.y * s, w: srcW * s, h: srcH * s }));
  }
  if (!(dst.x <= 0 && dst.y <= 0 && dst.w >= frameW && dst.h >= frameH)) out.push(fx.crop(dst));
  return out;
}

/*
  Projekt beschreiben:
  { name, root (Projektordner am PC), w, h, fps,
    bin: [{ key, resource (Pfad am PC), frames (Länge in Bildern), name }],
    tracks: [{ type: 'audio'|'video', name, clips: [{ bin, in, out (Bilder im Clip), at (Bild auf der Zeitleiste), filters: [fx…] }] }],   // unten zuerst
    links: [[{track, at}, {track, at}]] – Bild und Ton eines Ausschnitts gehören zusammen }
  Ausgabe im aktuellen Kdenlive-Format 1.1 (eine Sequenz, Medien als <chain>, Zeiten als „HH:MM:SS.mmm“) –
  so liest es auch der Kdenlive-MCP (Jemo69/kdenlive-mcp), der nur dieses Format versteht.
*/
export function build(p) {
  const fps = p.fps;
  const tc = (f) => { const ms = Math.round((Math.max(0, f) / fps) * 1000); const h = Math.floor(ms / 3600e3), m = Math.floor(ms / 60e3) % 60, sec = Math.floor(ms / 1000) % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`; };
  const tcf = (f) => { const F = Math.round(fps); const fr = Math.max(0, Math.round(f)); const s0 = Math.floor(fr / F);
    return `${String(Math.floor(s0 / 3600)).padStart(2, '0')}:${String(Math.floor(s0 / 60) % 60).padStart(2, '0')}:${String(s0 % 60).padStart(2, '0')}:${String(fr % F).padStart(2, '0')}`; };
  const ids = new Map();
  let n = 2;   // Kdenlive vergibt Clip-Nummern ab 2
  for (const b of p.bin) ids.set(b.key, { ...b, id: n++ });
  const seqBinId = n++;
  const total = Math.max(1, ...p.tracks.flatMap((t) => t.clips.map((c) => c.at + (c.out - c.in) + 1)));
  const uuid = `{${crypto.randomUUID()}}`;
  const fpsNum = Math.round(fps * 1000), fpsDen = 1000;
  const ar = (a, b) => { const g = (x, y) => (y ? g(y, x % y) : x); const d = g(a, b); return [a / d, b / d]; };
  const [dan, dad] = ar(p.w, p.h);
  let x = `<?xml version='1.0' encoding='utf-8'?>\n<mlt LC_NUMERIC="C" producer="main_bin" version="7.22.0" root="${esc(p.root)}">\n`;
  x += ` <profile description="${esc(`${p.w}x${p.h} ${num(fps, 2)} fps`)}" width="${p.w}" height="${p.h}" progressive="1" sample_aspect_num="1" sample_aspect_den="1" display_aspect_num="${dan}" display_aspect_den="${dad}" frame_rate_num="${fpsNum}" frame_rate_den="${fpsDen}" colorspace="709"/>\n`;
  x += ` <producer id="black_track" in="${tc(0)}" out="${tc(total - 1)}">\n` + prop('length', 2147483647) + prop('eof', 'continue') + prop('resource', 'black')
    + prop('aspect_ratio', 1) + prop('mlt_service', 'color') + prop('kdenlive:playlistid', 'black_track') + prop('mlt_image_format', 'rgba') + prop('set.test_audio', 0) + ' </producer>\n';
  let chainNo = 0;
  const chain = (b, extra = {}) => {
    const id = `chain${chainNo++}`;
    let s = ` <chain id="${id}" out="${tc(b.frames - 1)}">\n`;
    s += prop('length', b.frames) + prop('eof', 'pause') + prop('resource', b.resource) + prop('mlt_service', 'avformat-novalidate');
    s += prop('seekable', 1) + prop('kdenlive:clipname', b.name || path.basename(b.resource)) + prop('kdenlive:clip_type', 0) + prop('kdenlive:folderid', -1) + prop('kdenlive:id', b.id);
    for (const [k, v] of Object.entries(extra)) s += prop(k, v);
    return { id, xml: s + ' </chain>\n' };
  };
  // Spuren: je Spur eigene Clip-Instanzen (Bild-Spur ohne Ton, Ton-Spur ohne Bild), zwei Unter-Playlists wie Kdenlive
  p.tracks.forEach((t, ti) => {
    const audio = t.type === 'audio';
    const instId = new Map();
    for (const key of [...new Set(t.clips.map((c) => c.bin))]) {
      const c = chain(ids.get(key), audio ? { 'set.test_audio': 0, 'set.test_image': 1 } : { 'set.test_audio': 1, 'set.test_image': 0 });
      instId.set(key, c.id); x += c.xml;
    }
    x += ` <playlist id="playlist${ti * 2}">\n` + (audio ? prop('kdenlive:audio_track', 1) : '');
    let pos = 0;
    for (const c of [...t.clips].sort((a, b) => a.at - b.at)) {
      if (c.at > pos) x += `  <blank length="${tc(c.at - pos)}"/>\n`;
      const start = Math.max(c.at, pos);
      const cin = c.in + (start - c.at);
      if (c.out < cin) continue;
      x += `  <entry producer="${instId.get(c.bin)}" in="${tc(cin)}" out="${tc(c.out)}">\n` + prop('kdenlive:id', ids.get(c.bin).id, '   ');
      for (const f of c.filters || []) {
        x += '   <filter>\n' + prop('mlt_service', f.service, '    ') + prop('kdenlive_id', f.id, '    ') + prop('kdenlive:collapsed', 0, '    ');
        for (const [k, v] of Object.entries(f.props)) x += prop(k, v, '    ');
        x += '   </filter>\n';
      }
      x += '  </entry>\n';
      pos = start + (c.out - cin) + 1;
    }
    x += ' </playlist>\n';
    x += ` <playlist id="playlist${ti * 2 + 1}">\n` + (audio ? prop('kdenlive:audio_track', 1) : '') + ' </playlist>\n';
    x += ` <tractor id="tractor${ti}" in="${tc(0)}" out="${tc(total - 1)}">\n` + (audio ? prop('kdenlive:audio_track', 1) : '')
      + prop('kdenlive:trackheight', 67) + prop('kdenlive:timeline_active', 1) + prop('kdenlive:collapsed', 0) + prop('kdenlive:track_name', t.name || '')
      + prop('kdenlive:thumbs_format', '') + prop('kdenlive:audio_rec', '');
    x += `  <track hide="${audio ? 'video' : 'audio'}" producer="playlist${ti * 2}"/>\n  <track hide="${audio ? 'video' : 'audio'}" producer="playlist${ti * 2 + 1}"/>\n`;
    x += ' </tractor>\n';
  });
  // Sequenz: schwarze Grundspur + alle Spuren; Ton wird gemischt, Bilder übereinandergelegt (Durchsichtigkeit zählt)
  const groups = (p.links || []).map((pair) => ({ type: 'AVSplit', children: pair.map((l) => ({ type: 'Leaf', leaf: 'clip', data: `${l.track}:${l.at}` })) }));
  const firstVideo = p.tracks.findIndex((t) => t.type === 'video'), firstAudio = p.tracks.findIndex((t) => t.type === 'audio');
  x += ` <tractor id="${uuid}" in="${tc(0)}" out="${tc(total - 1)}">\n` + prop('kdenlive:uuid', uuid) + prop('kdenlive:clipname', p.name || 'Zentrale')
    + prop('kdenlive:sequenceproperties.hasAudio', firstAudio >= 0 ? 1 : 0) + prop('kdenlive:sequenceproperties.hasVideo', 1)
    + prop('kdenlive:sequenceproperties.activeTrack', firstVideo) + prop('kdenlive:sequenceproperties.tracksCount', p.tracks.length)
    + prop('kdenlive:sequenceproperties.documentuuid', uuid) + prop('kdenlive:duration', tcf(total)) + prop('kdenlive:maxduration', total)
    + prop('kdenlive:producer_type', 17) + prop('kdenlive:id', seqBinId) + prop('kdenlive:clip_type', 0) + prop('kdenlive:folderid', -1)
    + prop('kdenlive:sequenceproperties.groups', JSON.stringify(groups, null, 4))
    + prop('kdenlive:sequenceproperties.zoom', 8) + prop('kdenlive:sequenceproperties.verticalzoom', 1) + prop('kdenlive:sequenceproperties.guides', '[\n]\n')
    + prop('kdenlive:sequenceproperties.audioTarget', firstAudio) + prop('kdenlive:sequenceproperties.videoTarget', firstVideo)
    + prop('kdenlive:sequenceproperties.position', 0) + prop('kdenlive:sequenceproperties.scrollPos', 0)
    + prop('kdenlive:sequenceproperties.zonein', 0) + prop('kdenlive:sequenceproperties.zoneout', Math.min(total, 75)) + prop('kdenlive:sequenceproperties.disablepreview', 0);
  x += '  <track producer="black_track"/>\n';
  p.tracks.forEach((_, ti) => { x += `  <track producer="tractor${ti}"/>\n`; });
  p.tracks.forEach((t, ti) => {
    const audio = t.type === 'audio';
    x += '  <transition>\n' + prop('a_track', 0, '   ') + prop('b_track', ti + 1, '   ')
      + (audio ? prop('mlt_service', 'mix', '   ') + prop('kdenlive_id', 'mix', '   ') + prop('sum', 1, '   ') + prop('accepts_blanks', 1, '   ')
        : prop('compositing', 0, '   ') + prop('distort', 0, '   ') + prop('rotate_center', 0, '   ') + prop('mlt_service', 'qtblend', '   '))
      + prop('internal_added', 237, '   ') + prop('always_active', 1, '   ') + '  </transition>\n';
  });
  x += ' </tractor>\n';
  // Projektablage (Bin): eigene Clip-Einträge + die Sequenz
  const binChains = [...ids.values()].map((b) => chain(b));
  for (const c of binChains) x += c.xml;
  x += ' <playlist id="main_bin">\n';
  const dp = { audioChannels: 2, compositing: 1, documentid: String(Date.now()), enableproxy: 0, generateproxy: 0, kdenliveversion: '23.08.5',
    seekOffset: 30000, uuid, version: '1.1', opensequences: uuid, activetimeline: uuid };
  for (const [k, v] of Object.entries(dp)) x += prop('kdenlive:docproperties.' + k, v);
  x += prop('kdenlive:documentnotes', p.notes || '') + prop('xml_retain', 1);
  x += `  <entry producer="${uuid}" in="${tc(0)}" out="${tc(0)}"/>\n`;
  for (const [i, b] of [...ids.values()].entries()) x += `  <entry producer="${binChains[i].id}" in="${tc(0)}" out="${tc(b.frames - 1)}"/>\n`;
  x += ' </playlist>\n';
  x += ` <tractor id="tractor${p.tracks.length}" in="${tc(0)}" out="${tc(total - 1)}">\n` + prop('kdenlive:projectTractor', 1)
    + `  <track producer="${uuid}" in="${tc(0)}" out="${tc(total - 1)}"/>\n </tractor>\n</mlt>\n`;
  return x;
}

export const frames = (sec, fps) => Math.max(0, Math.round(sec * fps));
