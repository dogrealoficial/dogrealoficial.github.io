// Áudio: síntese de voz, tratamento de locutor e utilitários.
export const SR = 44100;

let _ctx;
export function actx() {
  if (!_ctx) _ctx = new (window.AudioContext || window.webkitAudioContext)();
  return _ctx;
}

export async function decode(arrayBuffer) {
  return await actx().decodeAudioData(arrayBuffer.slice(0));
}

// Mistura qualquer AudioBuffer para mono Float32 na taxa SR.
export function toMono(buf) {
  const n = buf.length, out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels;
  }
  return buf.sampleRate === SR ? out : resample(out, buf.sampleRate / SR);
}

// Reamostragem linear. ratio > 1 encurta (e deixa mais agudo se tocado na mesma taxa).
export function resample(x, ratio) {
  const n = Math.floor(x.length / ratio), y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * ratio, k = p | 0, f = p - k;
    y[i] = (x[k] || 0) * (1 - f) + (x[k + 1] || 0) * f;
  }
  return y;
}

// Muda a velocidade sem mudar o tom (WSOLA). rate > 1 = mais rápido.
export function stretch(x, rate) {
  if (Math.abs(rate - 1) < 0.005) return x;
  const N = Math.round(SR * 0.04), Hs = N >> 1, Ha = Hs * rate, tol = Math.round(SR * 0.012);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const outLen = Math.ceil(x.length / rate) + N;
  const y = new Float32Array(outLen), norm = new Float32Array(outLen);
  let prev = 0;
  for (let k = 0; ; k++) {
    const nominal = Math.round(k * Ha), op = k * Hs;
    if (nominal + N + tol >= x.length || op + N >= outLen) break;
    let pos = nominal;
    if (k > 0) {
      const nat = prev + Hs;
      let best = -Infinity;
      for (let d = -tol; d <= tol; d += 2) {
        const p = nominal + d;
        if (p < 0) continue;
        let s = 0;
        for (let i = 0; i < N; i += 4) s += x[p + i] * (x[nat + i] || 0);
        if (s > best) { best = s; pos = p; }
      }
    }
    for (let i = 0; i < N; i++) { y[op + i] += x[pos + i] * win[i]; norm[op + i] += win[i]; }
    prev = pos;
  }
  const len = Math.ceil(x.length / rate);
  for (let i = 0; i < len; i++) if (norm[i] > 1e-3) y[i] /= norm[i];
  return y.subarray(0, len);
}

function impulse(ctx, sec, decay) {
  const len = Math.floor(SR * sec), b = ctx.createBuffer(2, len, SR);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return b;
}

// Tratamento de voz completo. fx = {speed, pitch(semitons), bass(dB), pres(dB), comp(0-100), rev(0-40)}
export async function processVoice(mono, fx) {
  let x = mono;
  const pf = Math.pow(2, (fx.pitch || 0) / 12);
  if (Math.abs(pf - 1) > 0.001) x = resample(x, pf);           // muda tom e duração
  x = stretch(x, (fx.speed || 1) / pf);                         // corrige duração + velocidade
  const tail = fx.rev > 0 ? 1.2 : 0.05;
  const ctx = new OfflineAudioContext(1, x.length + Math.floor(SR * tail), SR);
  const src = ctx.createBufferSource();
  const b = ctx.createBuffer(1, x.length, SR); b.copyToChannel(x, 0); src.buffer = b;
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 75;
  const low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 170; low.gain.value = fx.bass || 0;
  const mud = ctx.createBiquadFilter(); mud.type = 'peaking'; mud.frequency.value = 400; mud.Q.value = 1; mud.gain.value = -(fx.bass || 0) * 0.3;
  const pres = ctx.createBiquadFilter(); pres.type = 'peaking'; pres.frequency.value = 3200; pres.Q.value = 0.8; pres.gain.value = fx.pres || 0;
  const air = ctx.createBiquadFilter(); air.type = 'highshelf'; air.frequency.value = 9000; air.gain.value = (fx.pres || 0) * 0.4;
  const comp = ctx.createDynamicsCompressor();
  const c = (fx.comp || 0) / 100;
  comp.threshold.value = -6 - c * 28; comp.ratio.value = 1 + c * 7; comp.knee.value = 8; comp.attack.value = 0.004; comp.release.value = 0.12;
  src.connect(hp); hp.connect(low); low.connect(mud); mud.connect(pres); pres.connect(air); air.connect(comp);
  const dry = ctx.createGain(); comp.connect(dry); dry.connect(ctx.destination);
  if (fx.rev > 0) {
    const cv = ctx.createConvolver(); cv.buffer = impulse(ctx, 1.1, 3.5);
    const wet = ctx.createGain(); wet.gain.value = fx.rev / 100;
    comp.connect(cv); cv.connect(wet); wet.connect(ctx.destination);
  }
  src.start();
  const out = await ctx.startRendering();
  const d = out.getChannelData(0);
  // normaliza para -1 dBFS e corta silêncio final
  let peak = 0, last = 0;
  for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; if (a > 0.002) last = i; }
  const g = peak > 0 ? 0.89 / peak : 1;
  const res = new Float32Array(Math.min(d.length, last + Math.floor(SR * 0.08)));
  for (let i = 0; i < res.length; i++) res[i] = d[i] * g;
  return res;
}

export function concat(parts, gapSec) {
  const gap = Math.floor(gapSec * SR);
  const total = parts.reduce((s, p) => s + p.length, 0) + gap * Math.max(0, parts.length - 1);
  const y = new Float32Array(total);
  let o = 0; const marks = [];
  parts.forEach((p, i) => { y.set(p, o); marks.push([o / SR, (o + p.length) / SR]); o += p.length + (i < parts.length - 1 ? gap : 0); });
  return { data: y, marks };
}

export function wavBlob(mono, sr = SR) {
  const n = mono.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, mono[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

// Picos para desenhar a forma de onda (100 por segundo).
export function peaks(buf, perSec = 100) {
  const d = buf.getChannelData(0), step = Math.max(1, Math.floor(buf.sampleRate / perSec));
  const n = Math.ceil(d.length / step), p = new Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = i * step, e = Math.min(d.length, j + step); j < e; j += 4) { const a = Math.abs(d[j]); if (a > m) m = a; }
    p[i] = Math.round(m * 100) / 100;
  }
  return p;
}

export function paragraphs(text) {
  return text.split(/\n\s*\n/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Divide um parágrafo em legendas curtas e distribui o tempo pelo número de letras.
export function captionsFor(par, t0, t1) {
  const words = par.split(' '), chunks = []; let cur = '';
  for (const w of words) {
    const nx = cur ? cur + ' ' + w : w;
    if (nx.length > 42 && cur) { chunks.push(cur); cur = w; }
    else cur = nx;
    if (/[.!?;:]$/.test(w) && cur.length > 14) { chunks.push(cur); cur = ''; }
  }
  if (cur) chunks.push(cur);
  const tot = chunks.reduce((s, c) => s + c.length, 0), out = []; let t = t0;
  for (const c of chunks) { const d = (t1 - t0) * c.length / tot; out.push({ t0: t, t1: t + d, text: c }); t += d; }
  return out;
}

// ---- Motores de voz ----
let piper;
async function loadPiper() {
  if (piper) return piper;
  const srcs = ['https://cdn.jsdelivr.net/npm/@diffusionstudio/vits-web@1.0.3/+esm', 'https://esm.sh/@diffusionstudio/vits-web@1.0.3'];
  let err;
  for (const s of srcs) { try { piper = await import(s); return piper; } catch (e) { err = e; } }
  throw new Error('Não consegui carregar o motor de voz (' + (err && err.message) + ')');
}

export async function ttsPiper(text, voiceId, onProg) {
  const p = await loadPiper();
  const blob = await p.predict({ text, voiceId }, pr => { if (pr.total) onProg && onProg(pr.loaded / pr.total); });
  return toMono(await decode(await blob.arrayBuffer()));
}

export async function elevenVoices(key) {
  const r = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key } });
  if (!r.ok) throw new Error('ElevenLabs recusou a chave (' + r.status + ')');
  return (await r.json()).voices || [];
}

export async function ttsEleven(text, o) {
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(o.voice)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': o.key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: o.model, voice_settings: { stability: o.stability, similarity_boost: o.similarity, style: o.style, use_speaker_boost: true } })
  });
  if (!r.ok) {
    let m = r.status + '';
    try { const j = await r.json(); m += ' ' + (j.detail && (j.detail.message || j.detail.status || JSON.stringify(j.detail))); } catch (_) {}
    throw new Error('ElevenLabs: ' + m);
  }
  return toMono(await decode(await r.arrayBuffer()));
}
