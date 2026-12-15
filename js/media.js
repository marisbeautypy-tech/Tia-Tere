// Lectura del archivo de video sin cargarlo entero en memoria:
// se lee sólo el índice (caja "moov") para saber dónde está cada cuadro,
// y después se leen los cuadros que hagan falta directamente del archivo.

import { createFile, MP4BoxBuffer, DataStream, Endianness } from '../vendor/mp4box.mjs';

async function readBytes(file, start, len) {
  return new Uint8Array(await file.slice(start, start + len).arrayBuffer());
}

async function topLevelBoxes(file) {
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= file.size) {
    const h = await readBytes(file, pos, 16);
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let size = dv.getUint32(0);
    const type = String.fromCharCode(h[4], h[5], h[6], h[7]);
    if (size === 1) size = Number(dv.getBigUint64(8));
    else if (size === 0) size = file.size - pos;
    if (size < 8) break;
    boxes.push({ type, start: pos, size });
    pos += size;
  }
  return boxes;
}

function codecDescription(entry) {
  const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  if (!box) return undefined;
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  box.write(stream);
  return new Uint8Array(stream.buffer, 8); // sin la cabecera de la caja
}

function audioSpecificConfig(entry) {
  try {
    const esd = entry.esds.esd;
    const dcd = esd.descs.find((d) => d.tag === 4) || esd.descs[0];
    const dsi = dcd.descs.find((d) => d.tag === 5) || dcd.descs[0];
    return new Uint8Array(dsi.data);
  } catch (e) {
    return undefined;
  }
}

// Desplazamiento de la "lista de edición" (elst): cuánto hay que restar a los tiempos
// guardados para obtener el momento real en que se ve/escucha cada cuadro.
function editShift(trak, trackTimescale, movieTimescale) {
  const entries = trak.edts && trak.edts.elst && trak.edts.elst.entries;
  if (!entries || !entries.length) return 0;
  let delay = 0;
  for (const en of entries) {
    if (en.media_time === -1) { delay += en.segment_duration / movieTimescale; continue; }
    return en.media_time / trackTimescale - delay;
  }
  return 0;
}

function rotationOf(matrix) {
  if (!matrix) return 0;
  const a = matrix[0], b = matrix[1];
  let deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  deg = ((deg % 360) + 360) % 360;
  return Math.round(deg / 90) * 90 % 360;
}

// Devuelve { duration, video: {...}, audio: {...} } con la tabla de cuadros de cada pista.
export async function parseMp4(file) {
  const boxes = await topLevelBoxes(file);
  const ftyp = boxes.find((b) => b.type === 'ftyp');
  const moov = boxes.find((b) => b.type === 'moov');
  if (!moov) throw new Error('No encontré el índice del video (moov).');
  if (boxes.some((b) => b.type === 'moof')) throw new Error('Video fragmentado: no soportado.');

  const parts = [];
  if (ftyp) parts.push(await readBytes(file, ftyp.start, ftyp.size));
  parts.push(await readBytes(file, moov.start, moov.size));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { joined.set(p, off); off += p.length; }

  const mp4 = createFile(false);
  const info = await new Promise((resolve, reject) => {
    mp4.onReady = resolve;
    mp4.onError = (e) => reject(new Error(String(e)));
    mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(joined.buffer, 0));
    mp4.flush();
  });

  const result = { duration: info.duration / info.timescale, video: null, audio: null };

  const vInfo = info.videoTracks[0];
  if (vInfo) {
    const trak = mp4.getTrackById(vInfo.id);
    const entry = trak.mdia.minf.stbl.stsd.entries[0];
    const shift = Math.round(editShift(trak, vInfo.timescale, info.timescale) * vInfo.timescale);
    const samples = mp4.getTrackSamplesInfo(vInfo.id).map((s) => ({
      offset: s.offset, size: s.size, cts: s.cts - shift, dts: s.dts - shift,
      duration: s.duration, sync: !!s.is_sync,
    }));
    result.video = {
      codec: vInfo.codec,
      codedWidth: vInfo.video.width,
      codedHeight: vInfo.video.height,
      description: codecDescription(entry),
      timescale: vInfo.timescale,
      rotation: rotationOf(vInfo.matrix || trak.tkhd.matrix),
      samples,
    };
  }

  const aInfo = info.audioTracks[0];
  if (aInfo) {
    const trak = mp4.getTrackById(aInfo.id);
    const entry = trak.mdia.minf.stbl.stsd.entries[0];
    const shift = Math.round(editShift(trak, aInfo.timescale, info.timescale) * aInfo.timescale);
    const samples = mp4.getTrackSamplesInfo(aInfo.id).map((s) => ({
      offset: s.offset, size: s.size, cts: s.cts - shift, dts: s.dts - shift, duration: s.duration,
    }));
    result.audio = {
      codec: aInfo.codec,
      sampleRate: aInfo.audio.sample_rate,
      channels: aInfo.audio.channel_count,
      timescale: aInfo.timescale,
      description: audioSpecificConfig(entry),
      samples,
    };
  }
  return result;
}

// Lee los datos de varios cuadros seguidos con una sola lectura del archivo.
export async function readSamples(file, samples) {
  if (!samples.length) return [];
  let lo = Infinity, hi = 0;
  for (const s of samples) { lo = Math.min(lo, s.offset); hi = Math.max(hi, s.offset + s.size); }
  if (hi - lo > 64 * 1024 * 1024) {
    // demasiado separados: de a uno
    return Promise.all(samples.map((s) => readBytes(file, s.offset, s.size)));
  }
  const block = await readBytes(file, lo, hi - lo);
  return samples.map((s) => block.subarray(s.offset - lo, s.offset - lo + s.size));
}

// Decodifica todo el audio del archivo (para transcribir y para exportar).
export async function decodeAudio(file) {
  const data = await file.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  try {
    return await new Promise((resolve, reject) => {
      const p = ac.decodeAudioData(data, resolve, reject);
      if (p && p.catch) p.catch(reject);
    });
  } finally {
    ac.close && ac.close();
  }
}

// Pasa el audio a 16 kHz mono (lo que necesita el reconocimiento de voz).
export async function toMono16k(buffer) {
  const len = Math.ceil(buffer.duration * 16000);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const oac = new OAC(1, len, 16000);
  const src = oac.createBufferSource();
  src.buffer = buffer;
  src.connect(oac.destination);
  src.start();
  const out = await oac.startRendering();
  return out.getChannelData(0);
}

// Volumen (dB) cada 20 ms, para encontrar pausas.
export function loudness(samples, sampleRate, hop = 0.02) {
  const n = Math.round(sampleRate * hop);
  const frames = Math.floor(samples.length / n);
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * n; i < (f + 1) * n; i++) sum += samples[i] * samples[i];
    env[f] = 10 * Math.log10(sum / n + 1e-12);
  }
  return { env, hop };
}
