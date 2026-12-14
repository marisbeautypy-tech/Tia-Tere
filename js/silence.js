// Detección de silencios midiendo el volumen del audio. No usa IA:
// calcula cuánto "suena" cada pedacito de 20 ms y corta donde está por debajo de un umbral.

const HOP = 0.02; // segundos por medición

// Archivos más grandes que esto se analizan reproduciéndolos (más lento pero gasta menos memoria).
export const MAX_DECODE_BYTES = 450 * 1024 * 1024;

function newAudioContext() {
  const AC = window.AudioContext || window.webkitAudioContext;
  return new AC();
}

// Forma rápida: decodificar todo el audio de una vez.
export async function analyzeByDecoding(file) {
  const data = await file.arrayBuffer();
  const ac = newAudioContext();
  try {
    const audio = await new Promise((resolve, reject) => {
      const p = ac.decodeAudioData(data, resolve, reject);
      if (p && p.catch) p.catch(reject);
    });
    const n = Math.round(audio.sampleRate * HOP);
    const frames = Math.floor(audio.length / n);
    const env = new Float32Array(frames);
    const chans = [];
    for (let c = 0; c < audio.numberOfChannels; c++) chans.push(audio.getChannelData(c));
    for (let f = 0; f < frames; f++) {
      let sum = 0;
      const start = f * n;
      for (const ch of chans) {
        for (let i = start; i < start + n; i++) sum += ch[i] * ch[i];
      }
      env[f] = 10 * Math.log10(sum / (n * chans.length) + 1e-12);
    }
    return { env, hop: HOP, duration: audio.duration };
  } finally {
    ac.close && ac.close();
  }
}

// Forma lenta: reproducir el video sin sonido hacia los parlantes y medir el volumen.
// Hay que llamarla directamente desde un toque del usuario (requisito de iPhone).
export function analyzeByPlaying(url, onProgress) {
  const v = document.createElement('video');
  v.src = url;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
  document.body.appendChild(v);

  const ac = newAudioContext();
  ac.resume();
  const src = ac.createMediaElementSource(v);
  const an = ac.createAnalyser();
  an.fftSize = 2048;
  const mute = ac.createGain();
  mute.gain.value = 0;
  src.connect(an);
  an.connect(mute);
  mute.connect(ac.destination);
  const playing = v.play();

  return new Promise((resolve, reject) => {
    const buf = new Float32Array(an.fftSize);
    const samples = [];
    const cleanup = () => { v.pause(); v.remove(); ac.close && ac.close(); };
    v.onerror = () => { cleanup(); reject(new Error('No se pudo leer el video')); };
    playing.then(() => {
      try { v.playbackRate = 2; } catch (e) { /* algunos celulares no lo permiten */ }
      const tick = () => {
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        samples.push([v.currentTime, 10 * Math.log10(sum / buf.length + 1e-12)]);
        if (v.duration) onProgress && onProgress(v.currentTime / v.duration);
        if (v.ended) {
          const duration = v.duration;
          cleanup();
          const frames = Math.ceil(duration / HOP);
          const env = new Float32Array(frames).fill(-120);
          // cada medición cubre ~45 ms de audio antes del momento medido
          for (const [t, db] of samples) {
            const a = Math.max(0, Math.floor((t - 0.05) / HOP));
            const b = Math.min(frames - 1, Math.floor(t / HOP));
            for (let f = a; f <= b; f++) env[f] = Math.max(env[f], db);
          }
          resolve({ env, hop: HOP, duration });
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    }).catch((e) => { cleanup(); reject(e); });
  });
}

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];
}

// Devuelve la lista de silencios [{s, e}] a quitar.
// sensitivity: 0.1 (suave) a 0.6 (agresivo). minPause: segundos. pad: margen que se deja junto a la voz.
export function findSilences(analysis, { sensitivity = 0.3, minPause = 0.4, pad = 0.1 } = {}) {
  const { env, hop, duration } = analysis;
  if (!env.length) return [];
  const sorted = Float32Array.from(env).sort();
  const floor = percentile(sorted, 0.1);
  const peak = percentile(sorted, 0.95);
  if (peak - floor < 6) return []; // casi no hay diferencia entre voz y silencio
  const thr = floor + sensitivity * (peak - floor);

  const out = [];
  let i = 0;
  while (i < env.length) {
    if (env[i] >= thr) { i++; continue; }
    let j = i;
    while (j < env.length && env[j] < thr) j++;
    const s = i * hop;
    const e = Math.min(duration, j * hop);
    if (e - s >= minPause) {
      const cs = s === 0 ? 0 : s + pad;            // al principio del video cortamos todo
      const ce = j >= env.length ? duration : e - pad; // y al final también
      if (ce - cs > 0.05) out.push({ s: cs, e: ce });
    }
    i = j;
  }
  return out;
}

// Quita los silencios de cada pedazo, respetando el orden y lo que ya se borró.
export function cutSilences(clips, silences, newId) {
  const result = [];
  for (const c of clips) {
    let pieces = [{ s: c.s, e: c.e }];
    for (const sil of silences) {
      if (sil.e <= c.s || sil.s >= c.e) continue;
      const next = [];
      for (const p of pieces) {
        if (sil.e <= p.s || sil.s >= p.e) { next.push(p); continue; }
        if (sil.s > p.s) next.push({ s: p.s, e: sil.s });
        if (sil.e < p.e) next.push({ s: sil.e, e: p.e });
      }
      pieces = next;
    }
    for (const p of pieces) if (p.e - p.s >= 0.08) result.push({ id: newId(), s: p.s, e: p.e });
  }
  return result;
}
