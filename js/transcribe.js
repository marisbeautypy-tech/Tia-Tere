// Transcripción: parte el audio en pedazos de hasta ~28 s cortando en pausas,
// los manda al worker de reconocimiento de voz y junta las palabras con sus tiempos.

import { loudness } from './media.js';

export const MODELS = {
  base: { id: 'onnx-community/whisper-base_timestamped', size: '75 MB' },
  small: { id: 'onnx-community/whisper-small_timestamped', size: '240 MB' },
};

let worker = null;
let nextId = 1;
const pending = new Map();
let onDownload = null;
let loadWaiters = [];

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./asr-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'download') onDownload && onDownload(data.loaded, data.total);
    else if (data.type === 'loaded') { loadWaiters.forEach((w) => w.resolve()); loadWaiters = []; }
    else if (data.type === 'result') { pending.get(data.id)?.resolve(data.chunks); pending.delete(data.id); }
    else if (data.type === 'error') {
      if (data.id && pending.has(data.id)) { pending.get(data.id).reject(new Error(data.message)); pending.delete(data.id); }
      else { loadWaiters.forEach((w) => w.reject(new Error(data.message))); loadWaiters = []; }
    }
  };
  worker.onerror = (e) => {
    const err = new Error(e.message || 'Falló el reconocimiento de voz');
    loadWaiters.forEach((w) => w.reject(err)); loadWaiters = [];
    pending.forEach((p) => p.reject(err)); pending.clear();
  };
  return worker;
}

function loadModel(model, downloadCb) {
  onDownload = downloadCb;
  return new Promise((resolve, reject) => {
    loadWaiters.push({ resolve, reject });
    getWorker().postMessage({ type: 'load', model });
  });
}

function transcribeChunk(audio) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ type: 'transcribe', id, audio }, [audio.buffer]);
  });
}

function percentile(arr, p) {
  const s = Float32Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

// Elige dónde partir el audio: el punto más silencioso entre 18 y 28 s de cada pedazo.
function splitPoints(env, hop, duration) {
  const pts = [0];
  let start = 0;
  while (duration - start > 28) {
    const a = Math.floor((start + 18) / hop);
    const b = Math.min(env.length - 1, Math.floor((start + 28) / hop));
    let best = b, bestV = Infinity;
    for (let i = a; i <= b; i++) {
      // promedio de 200 ms alrededor para no cortar en una micro-pausa dentro de una palabra
      let sum = 0, n = 0;
      for (let k = Math.max(0, i - 5); k <= Math.min(env.length - 1, i + 5); k++) { sum += env[k]; n++; }
      const v = sum / n;
      if (v < bestV) { bestV = v; best = i; }
    }
    start = best * hop;
    pts.push(start);
  }
  pts.push(duration);
  return pts;
}

// Achica el principio/fin de cada palabra a donde realmente hay sonido
// (Whisper a veces estira la última palabra de una frase hasta dentro del silencio).
function tightenWords(words, env, hop) {
  const floor = percentile(env, 0.1);
  const peak = percentile(env, 0.95);
  const thr = floor + 0.25 * (peak - floor);
  for (const w of words) {
    let a = Math.floor(w.s / hop), b = Math.min(env.length - 1, Math.ceil(w.e / hop) - 1);
    while (b > a && env[b] < thr) b--;
    while (a < b && env[a] < thr) a++;
    const ns = a * hop, ne = (b + 1) * hop;
    if (ne - ns >= 0.08) { w.s = Math.max(w.s, ns); w.e = Math.min(w.e, ne); }
  }
}

export async function transcribe(samples16k, { model = 'base', onStatus } = {}) {
  const sr = 16000;
  const duration = samples16k.length / sr;
  const { env, hop } = loudness(samples16k, sr);
  const floor = percentile(env, 0.1);
  const peak = percentile(env, 0.95);

  onStatus && onStatus({ phase: 'download', progress: 0 });
  await loadModel(MODELS[model].id, (loaded, total) => {
    onStatus && onStatus({ phase: 'download', progress: total ? loaded / total : 0, loaded, total });
  });

  const pts = splitPoints(env, hop, duration);
  const words = [];
  const started = Date.now();
  for (let i = 0; i < pts.length - 1; i++) {
    const s = pts[i], e = pts[i + 1];
    onStatus && onStatus({ phase: 'transcribe', progress: s / duration, elapsed: (Date.now() - started) / 1000 });
    // saltar pedazos sin voz (evita que el programa "invente" frases en el silencio)
    const seg = env.subarray(Math.floor(s / hop), Math.floor(e / hop));
    if (!seg.length || percentile(seg, 0.9) < floor + 0.2 * (peak - floor)) continue;
    const audio = samples16k.slice(Math.floor(s * sr), Math.floor(e * sr));
    const chunks = await transcribeChunk(audio);
    for (const c of chunks) {
      const text = (c.text || '').trim();
      if (!text) continue;
      let ws = c.timestamp[0], we = c.timestamp[1];
      if (ws == null) continue;
      if (we == null || we <= ws) we = ws + 0.3;
      ws = Math.min(e, s + ws);
      we = Math.min(e, s + we);
      if (we - ws < 0.02) continue;
      words.push({ text, s: ws, e: we });
    }
  }
  words.sort((a, b) => a.s - b.s);
  tightenWords(words, env, hop);
  words.forEach((w, i) => { w.id = i + 1; });
  onStatus && onStatus({ phase: 'done', progress: 1 });
  return words;
}
