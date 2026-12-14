import * as A from './audio.js';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 10);
const FPS = 30;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmtS = s => { s = Math.max(0, s); const m = Math.floor(s / 60); return m + ':' + String(Math.floor(s % 60)).padStart(2, '0'); };
const tcode = s => { const f = Math.floor(s * FPS + 1e-6), h = Math.floor(f / (3600 * FPS)), m = Math.floor(f / (60 * FPS)) % 60, sec = Math.floor(f / FPS) % 60, fr = f % FPS; return [h, m, sec, fr].map(n => String(n).padStart(2, '0')).join(':'); };
function toast(m, ms = 2600) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), ms); }

// ---------- Armazenamento (IndexedDB, só neste aparelho) ----------
const db = new Promise((ok, no) => {
  const r = indexedDB.open('estudio', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('blobs'); };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
async function idb(store, mode, fn) {
  const d = await db;
  return new Promise((ok, no) => { const tx = d.transaction(store, mode); const r = fn(tx.objectStore(store)); tx.oncomplete = () => ok(r && r.result); tx.onerror = () => no(tx.error); });
}
const kvGet = k => idb('kv', 'readonly', s => s.get(k));
const kvSet = (k, v) => idb('kv', 'readwrite', s => s.put(v, k));
const blobGet = k => idb('blobs', 'readonly', s => s.get(k));
const blobSet = (k, v) => idb('blobs', 'readwrite', s => s.put(v, k));
const blobDel = k => idb('blobs', 'readwrite', s => s.delete(k));

// ---------- Estado ----------
const TRACKS = [
  { id: 'T1', kind: 'text', label: 'T1 Texto' },
  { id: 'V2', kind: 'visual', label: 'V2 Sobrepor' },
  { id: 'V1', kind: 'visual', label: 'V1 Vídeo' },
  { id: 'A1', kind: 'audio', label: 'A1 Narração' },
  { id: 'A2', kind: 'audio', label: 'A2 Música' },
];
const RATIOS = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350] };
const blankProject = () => ({ name: 'Meu vídeo', ratio: '16:9', media: [], clips: [], tracks: { T1: {}, V2: {}, V1: {}, A1: {}, A2: {} }, duck: true, narrN: 0 });
let P = blankProject();
const urls = {};          // mediaId -> objectURL
const imgs = {};          // mediaId -> HTMLImageElement
const peakCache = {};     // mediaId -> peaks
let sel = null, t = 0, pps = 40, playing = false, tool = 'sel', snap = true;
let undoS = [], redoS = [];

const media = id => P.media.find(m => m.id === id);
const clipById = id => P.clips.find(c => c.id === id);
const trackOf = id => TRACKS.find(x => x.id === id);
const projEnd = () => P.clips.reduce((e, c) => Math.max(e, c.start + c.dur), 0);
function snapshot() { return JSON.stringify({ clips: P.clips, tracks: P.tracks }); }
function pushUndo() { undoS.push(snapshot()); if (undoS.length > 100) undoS.shift(); redoS = []; }
function restore(s) { const o = JSON.parse(s); P.clips = o.clips; P.tracks = o.tracks; if (sel && !clipById(sel)) sel = null; changed(); }
function undo() { if (!undoS.length) return; redoS.push(snapshot()); restore(undoS.pop()); }
function redo() { if (!redoS.length) return; undoS.push(snapshot()); restore(redoS.pop()); }

let saveH;
function save() {
  $('#saveState').textContent = 'salvando…';
  clearTimeout(saveH);
  saveH = setTimeout(async () => { try { await kvSet('project', P); $('#saveState').textContent = 'salvo'; } catch (e) { $('#saveState').textContent = 'erro ao salvar'; } }, 500);
}
function changed() { cleanupEls(); renderTL(); renderInsp(); syncMedia(); draw(); save(); }

// ---------- Mídia ----------
function kindOf(f) {
  const ty = f.type || '';
  if (ty.startsWith('video')) return 'video';
  if (ty.startsWith('audio')) return 'audio';
  if (ty.startsWith('image')) return 'image';
  const e = (f.name.split('.').pop() || '').toLowerCase();
  if (['mp4', 'mov', 'webm', 'mkv', 'm4v'].includes(e)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'].includes(e)) return 'audio';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic'].includes(e)) return 'image';
  return null;
}
function loadMeta(kind, url) {
  return new Promise((ok, no) => {
    if (kind === 'image') { const i = new Image(); i.onload = () => ok({ w: i.naturalWidth, h: i.naturalHeight, el: i }); i.onerror = () => no(new Error('imagem inválida')); i.src = url; return; }
    const el = document.createElement(kind === 'video' ? 'video' : 'audio');
    el.preload = 'metadata'; el.muted = true; el.playsInline = true;
    el.onloadedmetadata = () => ok({ dur: el.duration, w: el.videoWidth, h: el.videoHeight, el });
    el.onerror = () => no(new Error('formato não suportado pelo navegador'));
    el.src = url;
  });
}
function thumbOf(src, w, h) {
  const c = document.createElement('canvas'), s = 160 / Math.max(w, h);
  c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}
async function videoThumb(el, dur) {
  return new Promise(ok => {
    el.onseeked = () => { try { ok(thumbOf(el, el.videoWidth, el.videoHeight)); } catch (_) { ok(''); } };
    el.currentTime = Math.min(1, dur / 3);
    setTimeout(() => ok(''), 4000);
  });
}
async function addMediaBlob(blob, name, extra = {}) {
  const kind = extra.kind || kindOf(blob.type ? blob : { type: '', name });
  if (!kind) { toast('Formato não reconhecido: ' + name); return null; }
  const id = uid(), url = URL.createObjectURL(blob);
  let meta;
  try { meta = await loadMeta(kind, url); } catch (e) { toast(name + ': ' + e.message); URL.revokeObjectURL(url); return null; }
  const m = { id, name, kind, dur: kind === 'image' ? 0 : meta.dur, w: meta.w || 0, h: meta.h || 0, thumb: '' };
  if (kind === 'image') { m.thumb = thumbOf(meta.el, meta.w, meta.h); imgs[id] = meta.el; }
  if (kind === 'video') m.thumb = await videoThumb(meta.el, meta.dur);
  if (kind === 'audio') { try { const b = await A.decode(await blob.arrayBuffer()); m.peaks = A.peaks(b); m.dur = b.duration; } catch (_) {} }
  if (!isFinite(m.dur)) m.dur = 10;
  Object.assign(m, extra.meta || {});
  urls[id] = url;
  await blobSet(id, blob);
  P.media.push(m); renderBin(); save();
  return m;
}
async function importFiles(files) {
  const list = [...files];
  for (let i = 0; i < list.length; i++) { toast(`Importando ${i + 1} de ${list.length}…`, 10000); await addMediaBlob(list[i], list[i].name); }
  toast(list.length > 1 ? 'Arquivos importados' : 'Arquivo importado');
}
function renderBin() {
  const L = $('#mlist'); L.innerHTML = '';
  for (const m of P.media) {
    const d = document.createElement('div'); d.className = 'mi'; d.draggable = true; d.dataset.id = m.id;
    const icon = m.kind === 'audio' ? '♪' : m.kind === 'video' ? '▶' : '';
    d.innerHTML = `<div class="th" style="${m.thumb ? `background-image:url(${m.thumb})` : ''}">${m.thumb ? '' : icon}</div><div class="nm"></div>${m.kind !== 'image' ? `<span class="du">${fmtS(m.dur)}</span>` : ''}<div class="act"><button title="Pôr no cursor">+</button><button title="Apagar da biblioteca">×</button></div>`;
    d.querySelector('.nm').textContent = m.name; d.title = m.name;
    const [bAdd, bDel] = d.querySelectorAll('button');
    bAdd.onclick = e => { e.stopPropagation(); addAtPlayhead(m); };
    bDel.onclick = e => { e.stopPropagation(); delMedia(m); };
    d.ondragstart = e => { e.dataTransfer.setData('text/plain', m.id); e.dataTransfer.effectAllowed = 'copy'; };
    d.ondblclick = () => addAtPlayhead(m);
    L.appendChild(d);
  }
  const fs = $('#vFileSel'); const prev = fs.value; fs.innerHTML = '';
  for (const m of P.media.filter(x => x.kind !== 'image')) { const o = document.createElement('option'); o.value = m.id; o.textContent = m.name; fs.appendChild(o); }
  if (prev) fs.value = prev;
}
async function delMedia(m) {
  const used = P.clips.filter(c => c.media === m.id).length;
  if (!confirm(`Apagar "${m.name}"${used ? ` e ${used} clipe(s) que usam este arquivo` : ''}?`)) return;
  pushUndo();
  P.clips = P.clips.filter(c => c.media !== m.id);
  P.media = P.media.filter(x => x !== m);
  await blobDel(m.id); if (urls[m.id]) URL.revokeObjectURL(urls[m.id]); delete urls[m.id];
  undoS = []; redoS = [];
  renderBin(); changed();
}

// ---------- Clipes ----------
function newClip(m, track, start) {
  const tk = trackOf(track).kind;
  const type = tk === 'audio' ? 'audio' : m.kind;
  const c = { id: uid(), track, type, media: m.id, start: Math.max(0, start), in: 0, dur: m.kind === 'image' ? 5 : m.dur, vol: 1, fi: 0, fo: 0 };
  if (type !== 'audio') Object.assign(c, { op: 1, sc: 1, x: 0, y: 0, fit: 'cover', br: 100, ct: 100, sa: 100, kb: m.kind === 'image' });
  if (track === 'V2' && type !== 'audio') Object.assign(c, { sc: 0.35, x: 30, y: -28, fit: 'contain' });
  return c;
}
function canDrop(m, track) {
  const k = trackOf(track).kind;
  if (k === 'text') return false;
  if (k === 'audio') return m.kind !== 'image';
  return m.kind !== 'audio';
}
function addMediaClip(m, track, start) {
  if (!canDrop(m, track)) { toast(m.kind === 'audio' ? 'Áudio vai nas faixas A1 ou A2' : 'Esse tipo não entra nessa faixa'); return null; }
  pushUndo();
  const c = newClip(m, track, start); P.clips.push(c); sel = c.id;
  changed(); return c;
}
function addAtPlayhead(m) {
  const track = m.kind === 'audio' ? (/^narra/i.test(m.name) ? 'A1' : 'A2') : 'V1';
  const c = addMediaClip(m, track, t);
  if (c) { seek(c.start + c.dur); ensureVisible(t); }
}
function splitClip(c, at) {
  if (at <= c.start + 0.04 || at >= c.start + c.dur - 0.04) return false;
  const n = JSON.parse(JSON.stringify(c)); n.id = uid();
  const cut = at - c.start;
  n.start = at; n.in = (c.in || 0) + cut; n.dur = c.dur - cut; n.fi = 0;
  c.dur = cut; c.fo = 0;
  if (c.type === 'text' && c.anim === 'type') n.anim = 'none';
  P.clips.push(n); return n;
}
function splitAtPlayhead() {
  const s = clipById(sel);
  const targets = s && t > s.start && t < s.start + s.dur ? [s] : P.clips.filter(c => t > c.start && t < c.start + c.dur);
  if (!targets.length) { toast('Coloque o cursor em cima de um clipe para dividir'); return; }
  pushUndo(); let last; targets.forEach(c => { last = splitClip(c, t) || last; });
  if (last) sel = last.id; changed();
}
function deleteSel(ripple) {
  const c = clipById(sel); if (!c) return;
  pushUndo();
  P.clips = P.clips.filter(x => x !== c);
  if (ripple) P.clips.forEach(x => { if (x.track === c.track && x.start >= c.start + c.dur - 0.001) x.start -= c.dur; });
  sel = null; changed();
}
function duplicateSel() {
  const c = clipById(sel); if (!c) return;
  pushUndo(); const n = JSON.parse(JSON.stringify(c)); n.id = uid(); n.start = c.start + c.dur; P.clips.push(n); sel = n.id; changed();
}
function fadeEnv(c, tt) {
  const l = tt - c.start; let f = 1;
  if (c.fi > 0 && l < c.fi) f = l / c.fi;
  if (c.fo > 0 && l > c.dur - c.fo) f = Math.min(f, (c.dur - l) / c.fo);
  return clamp(f, 0, 1);
}
const active = (c, tt) => tt >= c.start && tt < c.start + c.dur;

// ---------- Reprodução e áudio ----------
const els = {};   // clipId -> {el, g}
let ac, master, exportDest;
function ensureAudio() {
  if (!ac) {
    ac = A.actx(); master = ac.createGain();
    const lim = ac.createDynamicsCompressor(); lim.threshold.value = -4; lim.knee.value = 2; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.15;
    master.connect(lim); lim.connect(ac.destination);
    exportDest = ac.createMediaStreamDestination(); lim.connect(exportDest);
    Object.values(els).forEach(route);
  }
  if (ac.state === 'suspended') ac.resume();
}
function route(o) {
  if (o.g || !ac) return;
  try { const s = ac.createMediaElementSource(o.el); o.g = ac.createGain(); s.connect(o.g); o.g.connect(master); o.el.muted = false; } catch (e) { console.warn(e); }
}
function elFor(c) {
  let o = els[c.id];
  if (o && o.media === c.media) return o;
  const m = media(c.media); if (!m || !urls[m.id]) return null;
  const el = document.createElement(m.kind === 'video' ? 'video' : 'audio');
  el.preload = 'auto'; el.playsInline = true; el.src = urls[m.id];
  el.addEventListener('seeked', () => { if (!playing) draw(); });
  el.addEventListener('loadeddata', () => { if (!playing) { syncMedia(); draw(); } });
  if (!ac) el.muted = true;
  o = els[c.id] = { el, media: c.media };
  route(o);
  return o;
}
function cleanupEls() {
  for (const id in els) if (!clipById(id)) { const o = els[id]; o.el.pause(); o.el.removeAttribute('src'); o.el.load(); if (o.g) o.g.disconnect(); delete els[id]; }
}
function syncMedia() {
  const duckOn = P.duck && P.clips.some(c => c.track === 'A1' && !P.tracks.A1.mute && active(c, t));
  for (const c of P.clips) {
    if (!c.media || c.type === 'image') continue;
    const o = elFor(c); if (!o) continue;
    const el = o.el, on = active(c, t), target = (c.in || 0) + (t - c.start);
    if (on) {
      if (playing) {
        if (el.paused) { el.currentTime = target; el.play().catch(() => {}); }
        else if (Math.abs(el.currentTime - target) > 0.3) el.currentTime = target;
      } else {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - target) > 0.02 && el.readyState >= 1) el.currentTime = target;
      }
    } else {
      if (!el.paused) el.pause();
      if (playing && c.start > t && c.start - t < 1.2 && Math.abs(el.currentTime - (c.in || 0)) > 0.05 && !el.seeking) el.currentTime = c.in || 0;
    }
    const tk = P.tracks[c.track] || {};
    let g = on ? (c.vol ?? 1) * fadeEnv(c, t) : 0;
    if (tk.mute || (trackOf(c.track).kind === 'visual' && tk.hide)) g = 0;
    if (c.track === 'A2' && duckOn) g *= 0.22;
    if (o.g) o.g.gain.setTargetAtTime(g, ac.currentTime, 0.04);
    else el.volume = clamp(g, 0, 1);
  }
}
let raf, wall0, t0, onEnd;
function play() {
  if (playing) return;
  ensureAudio();
  if (t >= projEnd() - 0.02) t = 0;
  playing = true; wall0 = performance.now(); t0 = t; setPlayIcon();
  const loop = () => {
    if (!playing) return;
    t = t0 + (performance.now() - wall0) / 1000;
    const end = projEnd();
    if (t >= end) { t = end; pause(); if (onEnd) { const f = onEnd; onEnd = null; f(); } return; }
    syncMedia(); draw(); updPH(true);
    raf = requestAnimationFrame(loop);
  };
  syncMedia(); raf = requestAnimationFrame(loop);
}
function pause() {
  playing = false; cancelAnimationFrame(raf);
  Object.values(els).forEach(o => o.el.pause());
  setPlayIcon(); syncMedia(); draw(); updPH();
}
const toggle = () => (playing ? pause() : play());
function seek(tt) {
  t = Math.max(0, tt);
  if (playing) { wall0 = performance.now(); t0 = t; }
  syncMedia(); draw(); updPH();
}
function setPlayIcon() { $('#playIco').innerHTML = playing ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>' : '<path d="M7 5v14l12-7z"/>'; }

// ---------- Monitor ----------
const cv = $('#cv'), g2 = cv.getContext('2d');
function applyRatio() { const [w, h] = RATIOS[P.ratio]; cv.width = w; cv.height = h; $('#ratio').value = P.ratio; draw(); }
function wrapLines(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const w of para.split(' ')) {
      const nx = line ? line + ' ' + w : w;
      if (ctx.measureText(nx).width > maxW && line) { out.push(line); line = w; } else line = nx;
    }
    out.push(line);
  }
  return out;
}
function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
function drawVisual(c, W, H) {
  const m = media(c.media); if (!m) return;
  let src, sw, sh;
  if (c.type === 'image') { src = imgs[m.id]; if (!src || !src.complete) return; sw = src.naturalWidth; sh = src.naturalHeight; }
  else { const o = els[c.id]; if (!o || o.el.readyState < 2) return; src = o.el; sw = src.videoWidth; sh = src.videoHeight; }
  if (!sw || !sh) return;
  const fit = c.fit === 'contain' ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh);
  let s = fit * (c.sc ?? 1);
  if (c.kb) s *= 1 + 0.12 * clamp((t - c.start) / c.dur, 0, 1);
  const dw = sw * s, dh = sh * s;
  const dx = (W - dw) / 2 + (c.x || 0) / 100 * W, dy = (H - dh) / 2 + (c.y || 0) / 100 * H;
  g2.save();
  g2.globalAlpha = (c.op ?? 1) * fadeEnv(c, t);
  if (c.br !== 100 || c.ct !== 100 || c.sa !== 100) g2.filter = `brightness(${c.br}%) contrast(${c.ct}%) saturate(${c.sa}%)`;
  g2.drawImage(src, dx, dy, dw, dh);
  g2.restore();
}
function drawText(c, W, H) {
  const l = t - c.start, k = H / 1080 * (W < H ? 0.8 : 1);
  let alpha = fadeEnv(c, t), dy = 0, sc = 1, txt = c.text || '';
  if (c.anim === 'up') { const p = clamp(l / 0.45, 0, 1); dy = (1 - (1 - Math.pow(1 - p, 3))) * 60 * k; alpha *= p; }
  if (c.anim === 'pop') { const p = clamp(l / 0.35, 0, 1); sc = p < 1 ? 0.6 + 0.4 * (1 + 2.2 * Math.pow(p - 1, 3) + 1.2 * Math.pow(p - 1, 2)) : 1; alpha *= Math.min(1, p * 2); }
  if (c.anim === 'type') { const n = Math.floor(txt.length * clamp(l / Math.max(0.3, c.dur * 0.5), 0, 1)); txt = txt.slice(0, n); }
  if (!txt.trim()) return;
  const size = (c.size || 60) * k;
  g2.save();
  g2.globalAlpha = alpha;
  g2.font = `${c.bold ? 800 : 500} ${size}px ${c.font || 'system-ui, sans-serif'}`;
  g2.textBaseline = 'middle';
  const lines = wrapLines(g2, txt, W * 0.86), lh = size * 1.22;
  const blockH = lines.length * lh;
  const left = c.align === 'left';
  let cy = { top: H * 0.12, center: H * 0.5, bottom: H * 0.84, lower: H * 0.78 }[c.pos || 'bottom'];
  if (c.pos === 'top') cy += blockH / 2; else if (c.pos !== 'center') cy -= blockH / 2;
  cy += dy;
  const cx = left ? W * 0.07 : W / 2;
  g2.translate(cx, cy); g2.scale(sc, sc);
  g2.textAlign = left ? 'left' : 'center';
  lines.forEach((ln, i) => {
    const y = (i - (lines.length - 1) / 2) * lh, w = g2.measureText(ln).width, pad = size * 0.32;
    if (c.bgOn) { g2.fillStyle = c.bg || '#000000aa'; rr(g2, (left ? 0 : -w / 2) - pad, y - lh / 2, w + pad * 2, lh, size * 0.18); g2.fill(); }
    if (c.stroke) { g2.lineWidth = size * 0.12; g2.strokeStyle = '#000'; g2.lineJoin = 'round'; g2.strokeText(ln, 0, y); }
    g2.fillStyle = c.color || '#fff'; g2.fillText(ln, 0, y);
  });
  g2.restore();
}
function draw() {
  const W = cv.width, H = cv.height;
  g2.fillStyle = '#000'; g2.fillRect(0, 0, W, H);
  for (const tr of ['V1', 'V2']) {
    if (P.tracks[tr].hide) continue;
    P.clips.filter(c => c.track === tr && c.type !== 'audio' && active(c, t)).sort((a, b) => a.start - b.start).forEach(c => drawVisual(c, W, H));
  }
  if (!P.tracks.T1.hide) P.clips.filter(c => c.type === 'text' && active(c, t)).sort((a, b) => a.start - b.start).forEach(c => drawText(c, W, H));
  if (!P.clips.length) {
    g2.fillStyle = '#5b626d'; g2.textAlign = 'center'; g2.textBaseline = 'middle'; g2.font = `500 ${H / 24}px system-ui,sans-serif`;
    g2.fillText('Importe mídia e arraste para a timeline', W / 2, H / 2);
  }
  $('#tc').textContent = tcode(t);
}

// ---------- Timeline ----------
const tscroll = $('#tscroll'), tinner = $('#tinner'), tracksEl = $('#tracks');
function renderHeads() {
  const h = $('#theads'); h.innerHTML = '<div class="rh"></div>';
  for (const tr of TRACKS) {
    const d = document.createElement('div'); d.className = 'th2';
    const st = P.tracks[tr.id];
    const btn = tr.kind === 'audio' ? `<button class="${st.mute ? 'on' : ''}" title="Silenciar faixa">M</button>` : `<button class="${st.hide ? 'on' : ''}" title="Ocultar faixa">👁</button>`;
    d.innerHTML = `<span>${tr.id}</span>${btn}`; d.title = tr.label;
    d.querySelector('button').onclick = () => { pushUndo(); if (tr.kind === 'audio') st.mute = !st.mute; else st.hide = !st.hide; changed(); };
    h.appendChild(d);
  }
}
function renderTL() {
  renderHeads();
  const dur = Math.max(projEnd() + 20, tscroll.clientWidth / pps);
  const W = Math.ceil(dur * pps);
  tinner.style.width = W + 'px';
  drawRuler(W);
  tracksEl.innerHTML = '';
  for (const tr of TRACKS) {
    const row = document.createElement('div'); row.className = 'trk k' + tr.kind[0]; row.dataset.track = tr.id;
    row.ondragover = e => { e.preventDefault(); row.classList.add('over'); };
    row.ondragleave = () => row.classList.remove('over');
    row.ondrop = e => {
      e.preventDefault(); row.classList.remove('over');
      const m = media(e.dataTransfer.getData('text/plain')); if (!m) return;
      const x = e.clientX - row.getBoundingClientRect().left;
      addMediaClip(m, tr.id, x / pps);
    };
    for (const c of P.clips.filter(c => c.track === tr.id)) row.appendChild(clipEl(c));
    tracksEl.appendChild(row);
  }
  updPH();
}
function clipEl(c) {
  const d = document.createElement('div');
  d.className = 'clip ' + c.type + (c.id === sel ? ' sel' : ''); d.dataset.id = c.id;
  const w = Math.max(4, c.dur * pps);
  d.style.left = c.start * pps + 'px'; d.style.width = w + 'px';
  const m = media(c.media);
  const lb = document.createElement('div'); lb.className = 'lb';
  lb.textContent = c.type === 'text' ? 'T  ' + (c.text || '').replace(/\n/g, ' ') : (m ? m.name : '?') + (c.vol !== undefined && c.vol !== 1 ? `  ${Math.round(c.vol * 100)}%` : '');
  const pk = m && (m.peaks || peakCache[m.id]);
  if (pk && (c.type === 'audio')) {
    const cw = Math.min(4000, Math.ceil(w)), cvs = document.createElement('canvas'); cvs.width = cw; cvs.height = 30; cvs.style.width = cw + 'px';
    const x = cvs.getContext('2d'); x.fillStyle = '#d9ffe9';
    for (let i = 0; i < cw; i++) { const s = (c.in || 0) + i / pps; const v = pk[Math.floor(s * 100)] || 0; const h = Math.max(1, v * 28 * (c.vol ?? 1)); x.fillRect(i, 30 - h, 1, h); }
    d.appendChild(cvs);
  }
  if (m && m.thumb && c.type !== 'audio' && c.type !== 'text') { d.style.backgroundImage = `url(${m.thumb})`; d.style.backgroundSize = 'auto 100%'; d.style.backgroundRepeat = 'repeat-x'; d.style.backgroundBlendMode = 'luminosity'; }
  d.appendChild(lb);
  if (c.fi > 0) { const f = document.createElement('div'); f.className = 'fd i'; f.style.width = c.fi * pps + 'px'; d.appendChild(f); }
  if (c.fo > 0) { const f = document.createElement('div'); f.className = 'fd o'; f.style.width = c.fo * pps + 'px'; d.appendChild(f); }
  const hl = document.createElement('div'); hl.className = 'hd l'; const hr = document.createElement('div'); hr.className = 'hd r';
  d.append(hl, hr);
  d.addEventListener('pointerdown', e => clipDown(e, c, e.target === hl ? 'l' : e.target === hr ? 'r' : 'm'));
  return d;
}
function drawRuler(W) {
  const r = $('#rulerCv'), cw = Math.min(W, 32000); r.width = cw; r.style.width = cw + 'px';
  const x = r.getContext('2d'); x.clearRect(0, 0, cw, 24);
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]; const major = steps.find(s => s * pps >= 80) || 600;
  x.fillStyle = '#7c838d'; x.font = '10px system-ui'; x.textBaseline = 'top';
  for (let i = 0; i * major / 5 * pps < cw; i++) {
    const s = i * major / 5, px = Math.round(s * pps) + 0.5, isM = i % 5 === 0;
    x.fillRect(px, isM ? 12 : 18, 1, isM ? 12 : 6);
    if (isM) x.fillText(fmtS(s), px + 3, 2);
  }
}
function updPH(follow) {
  $('#ph').style.left = t * pps + 'px';
  $('#tc').textContent = tcode(t);
  if (follow) { const x = t * pps; if (x > tscroll.scrollLeft + tscroll.clientWidth - 40 || x < tscroll.scrollLeft) tscroll.scrollLeft = x - 40; }
}
function ensureVisible(tt) { const x = tt * pps; if (x > tscroll.scrollLeft + tscroll.clientWidth - 40 || x < tscroll.scrollLeft) tscroll.scrollLeft = Math.max(0, x - tscroll.clientWidth / 2); }
function xToT(clientX) { return Math.max(0, (clientX - tinner.getBoundingClientRect().left) / pps); }
function snapT(v, exclude) {
  if (!snap) return { v, hit: null };
  const th = 8 / pps; let best = null, bd = th;
  const cands = [0, t];
  P.clips.forEach(c => { if (c.id !== exclude) cands.push(c.start, c.start + c.dur); });
  for (const s of cands) { const d = Math.abs(s - v); if (d < bd) { bd = d; best = s; } }
  return best === null ? { v, hit: null } : { v: best, hit: best };
}
function showSnap(x) { const s = $('#snapline'); if (x === null) { s.style.display = 'none'; return; } s.style.display = 'block'; s.style.left = x * pps + 'px'; }

function clipDown(e, c, part) {
  if (e.button > 0) return;
  e.stopPropagation(); e.preventDefault();
  if (tool === 'raz') { pushUndo(); const n = splitClip(c, snapT(xToT(e.clientX), null).v); if (n) { sel = n.id; changed(); } else undoS.pop(); return; }
  if (playing) pause();
  sel = c.id; renderInsp();
  $$('.clip.sel').forEach(x => x.classList.remove('sel'));
  e.currentTarget.classList.add('sel');
  const before = snapshot(), x0 = e.clientX, o = { start: c.start, in: c.in || 0, dur: c.dur, track: c.track };
  const m = media(c.media), maxDur = m && m.kind !== 'image' ? m.dur : Infinity;
  let moved = false;
  const mv = ev => {
    const dx = (ev.clientX - x0) / pps;
    if (!moved && Math.abs(ev.clientX - x0) < 3) return;
    moved = true;
    if (part === 'm') {
      let s = Math.max(0, o.start + dx);
      const a = snapT(s, c.id), b = snapT(s + c.dur, c.id);
      if (a.hit !== null && (b.hit === null || Math.abs(a.v - s) <= Math.abs(b.v - s - c.dur))) { s = a.v; showSnap(a.hit); }
      else if (b.hit !== null) { s = b.v - c.dur; showSnap(b.hit); } else showSnap(null);
      c.start = Math.max(0, s);
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const row = under && under.closest('.trk');
      if (row && row.dataset.track !== c.track) {
        const tk = trackOf(row.dataset.track).kind, ck = trackOf(c.track).kind;
        if (tk === ck && (tk !== 'audio' || true)) { c.track = row.dataset.track; renderTL(); return; }
      }
    } else if (part === 'l') {
      let s = snapT(o.start + dx, c.id); showSnap(s.hit);
      let d = s.v - o.start;
      d = Math.max(d, -o.start);
      if (maxDur !== Infinity) d = Math.max(d, -o.in);
      d = Math.min(d, o.dur - 0.1);
      c.start = o.start + d; c.in = o.in + d; c.dur = o.dur - d;
    } else {
      let e2 = snapT(o.start + o.dur + dx, c.id); showSnap(e2.hit);
      c.dur = clamp(e2.v - o.start, 0.1, maxDur - o.in);
    }
    const el = tracksEl.querySelector(`.clip[data-id="${c.id}"]`);
    if (el) { el.style.left = c.start * pps + 'px'; el.style.width = Math.max(4, c.dur * pps) + 'px'; }
    syncMedia(); draw();
  };
  const up = () => {
    window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); showSnap(null);
    if (moved) { undoS.push(before); redoS = []; changed(); }
  };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
}
function scrubDown(e) {
  if (e.button > 0) return;
  if (e.target.closest('.clip')) return;
  if (sel) { sel = null; $$('.clip.sel').forEach(x => x.classList.remove('sel')); renderInsp(); }
  const wasPlaying = playing; if (playing) pause();
  seek(snapT(xToT(e.clientX), null).v);
  const mv = ev => seek(xToT(ev.clientX));
  const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (wasPlaying) play(); };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
}
function zoom(f, anchorT = t) {
  const ax = anchorT * pps - tscroll.scrollLeft;
  pps = clamp(pps * f, 4, 400); renderTL();
  tscroll.scrollLeft = anchorT * pps - ax;
}

// ---------- Propriedades ----------
let inspUndo = false;
function field(label, html) { return `<label>${label}</label>${html}`; }
function rng(k, label, min, max, step, val, fmt = v => v) { return `<label>${label} <span class="val" data-v="${k}">${fmt(val)}</span></label><input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${val}">`; }
function renderInsp() {
  const box = $('#insp'), c = clipById(sel);
  inspUndo = false;
  if (!c) { box.innerHTML = '<p class="hint">Selecione um clipe na timeline para ajustar volume, cor, posição, transições e texto.</p>'; return; }
  const m = media(c.media), pct = v => Math.round(v * 100) + '%', sec = v => (+v).toFixed(1) + 's';
  let h = `<div class="hint" style="margin-top:0"><b>${c.type === 'text' ? 'Texto' : (m ? m.name.replace(/</g, '&lt;') : '')}</b> · faixa ${c.track}</div>`;
  h += `<div class="row"><div>${field('Início (s)', `<input type="number" data-k="start" step="0.1" min="0" value="${c.start.toFixed(2)}">`)}</div><div>${field('Duração (s)', `<input type="number" data-k="dur" step="0.1" min="0.1" value="${c.dur.toFixed(2)}">`)}</div></div>`;
  if (c.type === 'text') {
    h += field('Texto', `<textarea data-k="text" style="min-height:70px">${(c.text || '').replace(/</g, '&lt;')}</textarea>`);
    h += field('Fonte', `<select data-k="font">${[['system-ui, sans-serif', 'Moderna'], ['Impact, "Arial Black", sans-serif', 'Impacto'], ['Georgia, serif', 'Clássica'], ['"Courier New", monospace', 'Máquina de escrever'], ['"Trebuchet MS", sans-serif', 'Arredondada']].map(([v, n]) => `<option value='${v}' ${c.font === v ? 'selected' : ''}>${n}</option>`).join('')}</select>`);
    h += rng('size', 'Tamanho', 20, 200, 2, c.size || 60, v => v);
    h += `<div class="row"><div>${field('Cor', `<input type="color" data-k="color" value="${c.color || '#ffffff'}">`)}</div><div>${field('Fundo', `<input type="color" data-k="bgc" value="${(c.bg || '#000000').slice(0, 7)}">`)}</div></div>`;
    h += `<div class="row" style="margin-top:8px"><label style="margin:0"><input type="checkbox" data-k="bold" ${c.bold ? 'checked' : ''}> Negrito</label><label style="margin:0"><input type="checkbox" data-k="stroke" ${c.stroke ? 'checked' : ''}> Contorno</label><label style="margin:0"><input type="checkbox" data-k="bgOn" ${c.bgOn ? 'checked' : ''}> Fundo</label></div>`;
    h += field('Posição', `<select data-k="pos">${[['top', 'Em cima'], ['center', 'Centro'], ['lower', 'Terço inferior'], ['bottom', 'Embaixo (legenda)']].map(([v, n]) => `<option value="${v}" ${c.pos === v ? 'selected' : ''}>${n}</option>`).join('')}</select>`);
    h += field('Alinhamento', `<select data-k="align"><option value="center" ${c.align !== 'left' ? 'selected' : ''}>Centralizado</option><option value="left" ${c.align === 'left' ? 'selected' : ''}>À esquerda</option></select>`);
    h += field('Animação de entrada', `<select data-k="anim">${[['none', 'Nenhuma'], ['up', 'Subir'], ['pop', 'Saltar'], ['type', 'Digitando']].map(([v, n]) => `<option value="${v}" ${c.anim === v ? 'selected' : ''}>${n}</option>`).join('')}</select>`);
  } else if (c.type === 'audio') {
    h += rng('vol', 'Volume', 0, 2, 0.05, c.vol ?? 1, pct);
  } else {
    if (c.type === 'video') h += rng('vol', 'Volume do vídeo', 0, 2, 0.05, c.vol ?? 1, pct);
    h += rng('op', 'Opacidade', 0, 1, 0.05, c.op ?? 1, pct);
    h += rng('sc', 'Escala', 0.1, 3, 0.01, c.sc ?? 1, pct);
    h += rng('x', 'Posição horizontal', -100, 100, 1, c.x || 0);
    h += rng('y', 'Posição vertical', -100, 100, 1, c.y || 0);
    h += field('Enquadramento', `<select data-k="fit"><option value="cover" ${c.fit !== 'contain' ? 'selected' : ''}>Preencher a tela (corta bordas)</option><option value="contain" ${c.fit === 'contain' ? 'selected' : ''}>Mostrar inteiro (barras)</option></select>`);
    if (c.type === 'image') h += `<label><input type="checkbox" data-k="kb" ${c.kb ? 'checked' : ''}> Zoom lento (efeito Ken Burns)</label>`;
    h += rng('br', 'Brilho', 30, 200, 1, c.br ?? 100, v => v + '%');
    h += rng('ct', 'Contraste', 30, 200, 1, c.ct ?? 100, v => v + '%');
    h += rng('sa', 'Saturação', 0, 200, 1, c.sa ?? 100, v => v + '%');
  }
  h += rng('fi', 'Transição de entrada (fade)', 0, Math.min(5, c.dur / 2), 0.1, c.fi || 0, sec);
  h += rng('fo', 'Transição de saída (fade)', 0, Math.min(5, c.dur / 2), 0.1, c.fo || 0, sec);
  h += `<div class="row" style="margin-top:14px"><button data-a="split">Dividir no cursor</button><button data-a="dup">Duplicar</button><button data-a="del" style="color:#ff8b8b">Excluir</button></div>`;
  box.innerHTML = h;
  box.querySelectorAll('[data-k]').forEach(inp => {
    const ev = inp.type === 'range' || inp.tagName === 'TEXTAREA' || inp.type === 'color' ? 'input' : 'change';
    inp.addEventListener(ev, () => {
      if (!inspUndo) { pushUndo(); inspUndo = true; }
      const k = inp.dataset.k;
      let v = inp.type === 'checkbox' ? inp.checked : inp.type === 'range' || inp.type === 'number' ? parseFloat(inp.value) : inp.value;
      if (k === 'bgc') { c.bg = v + 'cc'; }
      else if (k === 'start') c.start = Math.max(0, v || 0);
      else if (k === 'dur') { const mx = m && m.kind !== 'image' ? m.dur - (c.in || 0) : Infinity; c.dur = clamp(v || 0.1, 0.1, mx); }
      else c[k] = v;
      const sp = box.querySelector(`[data-v="${k}"]`);
      if (sp) { const f = { vol: pct, op: pct, sc: pct, fi: sec, fo: sec, br: x => x + '%', ct: x => x + '%', sa: x => x + '%' }[k] || (x => x); sp.textContent = f(v); }
      const ce = tracksEl.querySelector(`.clip[data-id="${c.id}"]`);
      if (['start', 'dur', 'fi', 'fo', 'vol', 'text'].includes(k)) { renderTL(); } else if (ce) ce.classList.add('sel');
      syncMedia(); draw(); save();
    });
  });
  box.querySelectorAll('[data-a]').forEach(b => b.onclick = () => ({ split: splitAtPlayhead, dup: duplicateSel, del: () => deleteSel(false) })[b.dataset.a]());
}

// ---------- Textos ----------
const TEMPLATES = [
  { n: 'Título grande', d: 'Centralizado, com contorno', c: { text: 'SEU TÍTULO AQUI', size: 120, bold: true, stroke: true, color: '#ffffff', pos: 'center', anim: 'pop', fi: 0, fo: 0.3, dur: 3, font: 'Impact, "Arial Black", sans-serif' } },
  { n: 'Legenda', d: 'Embaixo, com fundo escuro', c: { text: 'Texto da legenda', size: 54, bold: true, color: '#ffffff', bgOn: true, bg: '#000000aa', pos: 'bottom', anim: 'none', dur: 3 } },
  { n: 'Nome na tela', d: 'Terço inferior, à esquerda', c: { text: 'Nome da Pessoa\nCargo ou função', size: 52, bold: true, color: '#ffffff', bgOn: true, bg: '#c0262dcc', pos: 'lower', align: 'left', anim: 'up', fo: 0.3, dur: 4 } },
  { n: 'Chamada (CTA)', d: 'Amarelo, entra saltando', c: { text: 'PEÇA JÁ!', size: 140, bold: true, stroke: true, color: '#ffd23f', pos: 'center', anim: 'pop', fo: 0.2, dur: 2.5, font: 'Impact, "Arial Black", sans-serif' } },
  { n: 'Digitando', d: 'Letra por letra', c: { text: 'Era uma vez…', size: 72, color: '#ffffff', pos: 'center', anim: 'type', dur: 4, font: '"Courier New", monospace', bold: true } },
  { n: 'Texto simples', d: 'Sem efeitos', c: { text: 'Texto', size: 64, color: '#ffffff', pos: 'center', anim: 'none', fi: 0.3, fo: 0.3, dur: 3 } },
];
function addText(props, start = t) {
  const c = Object.assign({ id: uid(), track: 'T1', type: 'text', start, in: 0, dur: 3, fi: 0, fo: 0 }, JSON.parse(JSON.stringify(props)));
  P.clips.push(c); return c;
}
function renderTemplates() {
  const L = $('#tplist');
  TEMPLATES.forEach(tp => {
    const d = document.createElement('div'); d.className = 'tp'; d.innerHTML = `<b>${tp.n}</b><span>${tp.d}</span>`;
    d.onclick = () => { pushUndo(); const c = addText(tp.c); sel = c.id; changed(); ensureVisible(t); toast('Texto adicionado na faixa T1'); };
    L.appendChild(d);
  });
}

// ---------- Narração ----------
const PRESETS = {
  'Natural': { speed: 1, pitch: 0, bass: 0, pres: 0, comp: 0, rev: 0 },
  'Locutor': { speed: 0.97, pitch: -1.5, bass: 6, pres: 3, comp: 55, rev: 0 },
  'Rádio FM': { speed: 1.03, pitch: -1, bass: 8, pres: 5, comp: 80, rev: 0 },
  'Documentário': { speed: 0.93, pitch: -2, bass: 5, pres: 2, comp: 40, rev: 8 },
  'Comercial': { speed: 1.08, pitch: 0, bass: 4, pres: 5, comp: 70, rev: 0 },
  'Trailer épico': { speed: 0.88, pitch: -3.5, bass: 9, pres: 3, comp: 60, rev: 18 },
};
const FX = ['speed', 'pitch', 'bass', 'pres', 'comp', 'rev', 'gap'];
const fxFmt = { speed: v => Math.round(v * 100) + '%', pitch: v => (v > 0 ? '+' : '') + v + ' st', bass: v => '+' + v + ' dB', pres: v => '+' + v + ' dB', comp: v => v + '%', rev: v => v + '%', gap: v => (+v).toFixed(1) + 's' };
const fxId = k => '#fx' + k[0].toUpperCase() + k.slice(1);
function readFx() { const o = {}; FX.forEach(k => o[k] = parseFloat($(fxId(k)).value)); return o; }
function setFx(o) { Object.entries(o).forEach(([k, v]) => { $(fxId(k)).value = v; }); updFx(); }
function updFx() { FX.forEach(k => { $(fxId(k) + 'V').textContent = fxFmt[k]($(fxId(k)).value); }); localStorage.setItem('estudio.fx', JSON.stringify(readFx())); }
let lastVoice = null, micBlob = null, micRec = null;
function setupVoice() {
  const pr = $('#presets');
  Object.keys(PRESETS).forEach(n => { const b = document.createElement('button'); b.textContent = n; b.onclick = () => { setFx(PRESETS[n]); $$('#presets button').forEach(x => x.classList.toggle('on', x === b)); }; pr.appendChild(b); });
  FX.forEach(k => $(fxId(k)).addEventListener('input', () => { $$('#presets button').forEach(x => x.classList.remove('on')); updFx(); }));
  try { const s = JSON.parse(localStorage.getItem('estudio.fx')); if (s) setFx(s); else setFx(PRESETS['Locutor']); } catch (_) { setFx(PRESETS['Locutor']); }
  const eng = $('#vEngine');
  const showEng = () => {
    const v = eng.value;
    $('#vPiper').classList.toggle('hide', v !== 'piper'); $('#vEleven').classList.toggle('hide', v !== 'eleven');
    $('#vMic').classList.toggle('hide', v !== 'mic'); $('#vFile').classList.toggle('hide', v !== 'file');
    $('#vScript').classList.toggle('hide', v === 'mic' || v === 'file');
    $('#vGo').textContent = v === 'mic' || v === 'file' ? 'Aplicar tratamento' : 'Gerar narração';
    localStorage.setItem('estudio.engine', v);
  };
  eng.onchange = showEng; eng.value = localStorage.getItem('estudio.engine') || 'piper'; showEng();
  const k = localStorage.getItem('estudio.elkey'); if (k) { $('#elKey').value = k; $('#elRemember').checked = true; }
  $('#elRemember').onchange = () => { if ($('#elRemember').checked) localStorage.setItem('estudio.elkey', $('#elKey').value); else localStorage.removeItem('estudio.elkey'); };
  $('#elKey').onchange = () => { if ($('#elRemember').checked) localStorage.setItem('estudio.elkey', $('#elKey').value); };
  ['elStab', 'elSim', 'elSty'].forEach(id => { const u = () => $('#' + id + 'V').textContent = Math.round($('#' + id).value * 100) + '%'; $('#' + id).oninput = u; u(); });
  const sv = localStorage.getItem('estudio.elvoices');
  if (sv) fillElVoices(JSON.parse(sv));
  $('#elLoad').onclick = async () => {
    const key = $('#elKey').value.trim(); if (!key) { toast('Cole sua chave de API primeiro'); return; }
    try { const vs = await A.elevenVoices(key); const l = vs.map(v => ({ id: v.voice_id, n: v.name + (v.labels && v.labels.gender ? ' — ' + v.labels.gender : '') })); localStorage.setItem('estudio.elvoices', JSON.stringify(l)); fillElVoices(l); toast(l.length + ' vozes carregadas'); }
    catch (e) { toast(e.message, 5000); }
  };
  $('#elVoice').onchange = () => localStorage.setItem('estudio.elvoice', $('#elVoice').value);
  const txt = $('#vText'), cnt = () => $('#vCount').textContent = txt.value.length;
  txt.oninput = () => { cnt(); localStorage.setItem('estudio.script', txt.value); };
  const ss = localStorage.getItem('estudio.script'); if (ss !== null) txt.value = ss; cnt();
  $('#vPiperVoice').value = localStorage.getItem('estudio.piper') || 'pt_BR-faber-medium';
  $('#vPiperVoice').onchange = () => localStorage.setItem('estudio.piper', $('#vPiperVoice').value);
  $('#micRec').onclick = toggleMic;
  $('#vGo').onclick = generateVoice;
  $('#vAdd').onclick = () => addVoiceToTL(false);
  $('#vAddSub').onclick = () => addVoiceToTL(true);
  $('#vDl').onclick = () => { if (!lastVoice) return; dl(lastVoice.blob, `narracao-${Date.now()}.wav`); };
}
function fillElVoices(l) {
  const s = $('#elVoice'); s.innerHTML = '';
  l.forEach(v => { const o = document.createElement('option'); o.value = v.id; o.textContent = v.n; s.appendChild(o); });
  const keep = localStorage.getItem('estudio.elvoice'); if (keep) s.value = keep;
}
async function toggleMic() {
  const b = $('#micRec');
  if (micRec) { micRec.stop(); return; }
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: false } });
    const chunks = []; micRec = new MediaRecorder(st);
    micRec.ondataavailable = e => chunks.push(e.data);
    const t0m = Date.now(); const iv = setInterval(() => $('#micT').textContent = 'gravando ' + fmtS((Date.now() - t0m) / 1000), 250);
    micRec.onstop = () => { clearInterval(iv); st.getTracks().forEach(x => x.stop()); micBlob = new Blob(chunks, { type: micRec.mimeType }); micRec = null; b.textContent = '● Gravar de novo'; $('#micT').textContent = 'gravado: ' + fmtS((Date.now() - t0m) / 1000) + ' — agora toque em "Aplicar tratamento"'; };
    micRec.start(); b.textContent = '■ Parar';
  } catch (e) { toast('Não consegui acessar o microfone: ' + e.message, 5000); }
}
function vMsg(m, cls = '') { const e = $('#vMsg'); e.textContent = m; e.className = 'hint ' + cls; }
function vProg(p) { const b = $('#vProg'); if (p === null) { b.classList.add('hide'); return; } b.classList.remove('hide'); b.firstElementChild.style.width = Math.round(p * 100) + '%'; }
async function generateVoice() {
  const eng = $('#vEngine').value, fx = readFx(), btn = $('#vGo');
  btn.disabled = true; vMsg('Preparando…');
  try {
    let parts = [], pars = [];
    if (eng === 'mic' || eng === 'file') {
      let blob = micBlob;
      if (eng === 'file') { const id = $('#vFileSel').value; blob = id && await blobGet(id); }
      if (!blob) throw new Error(eng === 'mic' ? 'Grave sua voz primeiro' : 'Importe um áudio na aba Mídia primeiro');
      vMsg('Aplicando tratamento…'); vProg(0.3);
      const mono = A.toMono(await A.decode(await blob.arrayBuffer()));
      parts = [await A.processVoice(mono, fx)];
    } else {
      pars = A.paragraphs($('#vText').value);
      if (!pars.length) throw new Error('Escreva o roteiro primeiro');
      const opts = eng === 'eleven' ? { key: $('#elKey').value.trim(), voice: $('#elVoice').value, model: $('#elModel').value, stability: +$('#elStab').value, similarity: +$('#elSim').value, style: +$('#elSty').value } : null;
      if (opts && !opts.key) throw new Error('Cole sua chave de API do ElevenLabs');
      if (opts && !opts.voice) throw new Error('Toque em "Carregar" e escolha uma voz');
      for (let i = 0; i < pars.length; i++) {
        vMsg(`Gerando parágrafo ${i + 1} de ${pars.length}…`); vProg(i / pars.length);
        let mono;
        if (eng === 'piper') mono = await A.ttsPiper(pars[i], $('#vPiperVoice').value, p => { vMsg(`Baixando a voz (só na primeira vez)… ${Math.round(p * 100)}%`); vProg(p); });
        else mono = await A.ttsEleven(pars[i], opts);
        vMsg(`Tratando parágrafo ${i + 1}…`);
        parts.push(await A.processVoice(mono, fx));
      }
    }
    const { data, marks } = A.concat(parts, fx.gap);
    const blob = A.wavBlob(data);
    lastVoice = { blob, marks, pars, dur: data.length / A.SR };
    const au = $('#vAudio'); if (au.src) URL.revokeObjectURL(au.src); au.src = URL.createObjectURL(blob);
    $('#vOut').classList.remove('hide'); $('#vAddSub').classList.toggle('hide', !pars.length);
    vMsg(`Pronto: ${fmtS(lastVoice.dur)} de áudio. Ouça e, se gostar, ponha na timeline.`); vProg(null);
  } catch (e) {
    console.error(e); vProg(null);
    vMsg(e.message || String(e), 'err');
  } finally { btn.disabled = false; }
}
async function addVoiceToTL(withSubs) {
  if (!lastVoice) return;
  const n = ++P.narrN;
  const m = await addMediaBlob(lastVoice.blob, `Narração ${n}.wav`, { kind: 'audio' });
  if (!m) return;
  pushUndo();
  const start = t;
  const c = newClip(m, 'A1', start); P.clips.push(c); sel = c.id;
  if (withSubs) {
    lastVoice.pars.forEach((par, i) => {
      const [a, b] = lastVoice.marks[i];
      A.captionsFor(par, a, b).forEach(cp => addText({ ...TEMPLATES[1].c, text: cp.text, dur: Math.max(0.3, cp.t1 - cp.t0) }, start + cp.t0));
    });
  }
  changed(); ensureVisible(start);
  toast(withSubs ? 'Narração e legendas adicionadas' : 'Narração adicionada na faixa A1');
}

// ---------- Exportar ----------
function dl(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
function pickMime() {
  const opts = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1.640028,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return opts.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
let exporting = null;
async function exportVideo() {
  const end = projEnd();
  if (!end) { toast('A timeline está vazia'); return; }
  if (!window.MediaRecorder || !cv.captureStream) { toast('Este navegador não consegue exportar. Use o Chrome ou o Edge no computador.', 5000); return; }
  ensureAudio(); pause();
  const mime = pickMime(), ext = mime.includes('mp4') ? 'mp4' : 'webm';
  const ov = $('#ov'); ov.classList.remove('hide');
  $('#ovT').textContent = 'Exportando…';
  $('#ovM').textContent = `O vídeo é gravado em tempo real (${fmtS(end)}). Deixe esta aba aberta e visível até terminar.`;
  seek(0); await new Promise(r => setTimeout(r, 700));
  const stream = cv.captureStream(FPS);
  exportDest.stream.getAudioTracks().forEach(tr => stream.addTrack(tr));
  const chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: cv.width * cv.height > 1.5e6 ? 12e6 : 8e6, audioBitsPerSecond: 192000 });
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  let cancelled = false;
  const iv = setInterval(() => { $('#ovP').style.width = Math.round(t / end * 100) + '%'; }, 200);
  const done = new Promise(r => rec.onstop = r);
  exporting = { stop: () => { cancelled = true; pause(); rec.stop(); } };
  rec.start(500);
  onEnd = () => setTimeout(() => rec.state !== 'inactive' && rec.stop(), 250);
  play();
  await done;
  clearInterval(iv); exporting = null; onEnd = null;
  stream.getVideoTracks().forEach(x => x.stop());
  ov.classList.add('hide'); $('#ovP').style.width = '0';
  if (cancelled) { toast('Exportação cancelada'); return; }
  const blob = new Blob(chunks, { type: mime || 'video/webm' });
  dl(blob, ((P.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[\\/:*?"<>|]+/g, '').trim() || 'video') + '.' + ext);
  toast(`Vídeo exportado (${ext.toUpperCase()}, ${(blob.size / 1048576).toFixed(1)} MB)` + (ext === 'webm' ? '. Para Instagram ou WhatsApp, prefira exportar pelo Chrome atualizado, que gera MP4.' : ''), 6000);
}

// ---------- Ligações da interface ----------
function setTool(x) { tool = x; $('#tSel').classList.toggle('on', x === 'sel'); $('#tRaz').classList.toggle('on', x === 'raz'); document.body.classList.toggle('razor', x === 'raz'); }
function bind() {
  $$('.tabs button').forEach(b => b.onclick = () => { $$('.tabs button').forEach(x => x.classList.toggle('on', x === b)); ['media', 'voice', 'text'].forEach(n => $('#tab-' + n).classList.toggle('hide', n !== b.dataset.tab)); });
  const drop = $('#drop'), file = $('#file');
  drop.onclick = () => file.click();
  file.onchange = () => { importFiles(file.files); file.value = ''; };
  ['dragover', 'dragenter'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files.length) importFiles(e.dataTransfer.files); });
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer.files.length && !e.target.closest('#drop')) importFiles(e.dataTransfer.files); });

  $('#bPlay').onclick = toggle;
  $('#bStart').onclick = () => seek(0);
  $('#bEnd').onclick = () => seek(projEnd());
  $('#bPrev').onclick = () => seek(t - 1 / FPS);
  $('#bNext').onclick = () => seek(t + 1 / FPS);
  $('#bFull').onclick = () => (cv.requestFullscreen || cv.webkitRequestFullscreen || (() => {})).call(cv);
  $('#ratio').onchange = () => { P.ratio = $('#ratio').value; applyRatio(); save(); };
  $('#projName').oninput = () => { P.name = $('#projName').value; save(); };
  $('#bExport').onclick = exportVideo;
  $('#ovCancel').onclick = () => exporting && exporting.stop();
  $('#bNew').onclick = async () => {
    if (!confirm('Começar um projeto novo? A timeline e a biblioteca atuais serão apagadas deste aparelho.')) return;
    pause(); for (const m of P.media) { await blobDel(m.id); if (urls[m.id]) URL.revokeObjectURL(urls[m.id]); }
    P = blankProject(); sel = null; undoS = []; redoS = []; t = 0;
    $('#projName').value = P.name; $('#duck').checked = true; applyRatio(); renderBin(); changed();
  };

  $('#tSel').onclick = () => setTool('sel');
  $('#tRaz').onclick = () => setTool('raz');
  $('#tSplit').onclick = splitAtPlayhead;
  $('#tDel').onclick = () => deleteSel(false);
  $('#tRipple').onclick = () => deleteSel(true);
  $('#tUndo').onclick = undo; $('#tRedo').onclick = redo;
  $('#tSnap').onclick = () => { snap = !snap; $('#tSnap').classList.toggle('on', snap); };
  $('#duck').onchange = () => { P.duck = $('#duck').checked; syncMedia(); save(); };
  $('#tZi').onclick = () => zoom(1.5); $('#tZo').onclick = () => zoom(1 / 1.5);
  $('#tFit').onclick = () => { pps = clamp((tscroll.clientWidth - 30) / Math.max(5, projEnd()), 4, 400); renderTL(); tscroll.scrollLeft = 0; };
  tinner.addEventListener('pointerdown', scrubDown);
  tscroll.addEventListener('scroll', () => { $('#theads').scrollTop = tscroll.scrollTop; });
  tscroll.addEventListener('wheel', e => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoom(e.deltaY < 0 ? 1.2 : 1 / 1.2, xToT(e.clientX)); } }, { passive: false });
  window.addEventListener('resize', () => renderTL());
  document.addEventListener('pointerdown', () => { if (!ac) ensureAudio(); }, { once: true, capture: true });

  document.addEventListener('keydown', e => {
    if (e.target.closest('input,textarea,select')) return;
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (k === ' ') { e.preventDefault(); toggle(); }
    else if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && k === 'y') { e.preventDefault(); redo(); }
    else if (mod && k === 'd') { e.preventDefault(); duplicateSel(); }
    else if (k === 's' && !mod) splitAtPlayhead();
    else if (k === 'v') setTool('sel');
    else if (k === 'c' && !mod) setTool('raz');
    else if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSel(e.shiftKey); }
    else if (k === 'arrowleft') { e.preventDefault(); seek(t - (e.shiftKey ? 1 : 1 / FPS)); }
    else if (k === 'arrowright') { e.preventDefault(); seek(t + (e.shiftKey ? 1 : 1 / FPS)); }
    else if (k === 'home') seek(0);
    else if (k === 'end') seek(projEnd());
    else if (k === '+' || k === '=') zoom(1.5);
    else if (k === '-') zoom(1 / 1.5);
  });
}

async function init() {
  bind(); renderTemplates(); setupVoice();
  try {
    const saved = await kvGet('project');
    if (saved) {
      P = Object.assign(blankProject(), saved);
      for (const m of P.media) {
        const b = await blobGet(m.id); if (!b) continue;
        urls[m.id] = URL.createObjectURL(b);
        if (m.kind === 'image') { const i = new Image(); i.onload = () => draw(); i.src = urls[m.id]; imgs[m.id] = i; }
      }
      P.media = P.media.filter(m => urls[m.id]);
      P.clips = P.clips.filter(c => !c.media || urls[c.media]);
    }
  } catch (e) { console.warn('Não foi possível abrir o projeto salvo', e); }
  $('#projName').value = P.name; $('#duck').checked = P.duck !== false;
  applyRatio(); renderBin(); renderTL(); renderInsp(); syncMedia(); draw();
  $('#saveState').textContent = P.clips.length ? 'projeto carregado' : '';
}
window.__estudio = { get P() { return P; }, get t() { return t; }, _els: () => els, seek, changed, play, pause, splitAtPlayhead, A };
init();
