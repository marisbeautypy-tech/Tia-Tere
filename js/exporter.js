// Exportación.
//
// Método principal (WebCodecs): decodifica los cuadros del video original, los dibuja
// en un canvas vertical con título y subtítulos, y los vuelve a codificar. El audio se
// arma a partir de las mismas marcas de tiempo, así que voz e imagen quedan siempre
// sincronizadas y los cortes son exactos. No depende de reproducir el video.
//
// Método de respaldo (MediaRecorder): reproduce y graba. Sólo si el navegador no
// tiene WebCodecs o el archivo no se puede leer.

import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer.mjs';
import { readSamples } from './media.js';

const abortErr = () => new DOMException('cancelado', 'AbortError');

export function canExportWebCodecs() {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined'
    && typeof VideoFrame !== 'undefined';
}

export function canExportRecorder() {
  return !!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream);
}

function drawFrameCover(ctx, src, sw, sh, rotation, W, H) {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const rotated = rotation === 90 || rotation === 270;
  const dispW = rotated ? sh : sw;
  const dispH = rotated ? sw : sh;
  const scale = Math.max(W / dispW, H / dispH);
  ctx.save();
  ctx.translate(W / 2, H / 2);
  if (rotation) ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(src, (-sw * scale) / 2, (-sh * scale) / 2, sw * scale, sh * scale);
  ctx.restore();
}

async function pickVideoConfig(W, H, bitrate) {
  const codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.420028', 'avc1.640032'];
  for (const codec of codecs) {
    const config = { codec, width: W, height: H, bitrate, framerate: 30, avc: { format: 'avc' } };
    try {
      const r = await VideoEncoder.isConfigSupported(config);
      if (r.supported) return config;
    } catch (e) { /* probar el siguiente */ }
  }
  throw new Error('Este celular no puede codificar video H.264.');
}

async function pickAudioEncoder(sampleRate, channels) {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;
  const config = { codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels, bitrate: 160000 };
  try {
    const r = await AudioEncoder.isConfigSupported(config);
    if (r.supported) return config;
  } catch (e) { /* sin AAC */ }
  if (window.__ttTestOpus) { // sólo para pruebas en navegadores sin AAC
    const opus = { codec: 'opus', sampleRate, numberOfChannels: channels, bitrate: 128000 };
    if ((await AudioEncoder.isConfigSupported(opus)).supported) return opus;
  }
  return null;
}

// Ajusta los cortes a los cuadros reales del video para que imagen y sonido usen
// exactamente los mismos instantes.
function snapClips(clips, video) {
  const ts = video.timescale;
  const pts = video.samples.map((s) => s.cts / ts).sort((a, b) => a - b);
  const firstAtOrAfter = (t) => {
    let lo = 0, hi = pts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m] < t - 1e-6) lo = m + 1; else hi = m; }
    return lo;
  };
  const end = pts.length ? pts[pts.length - 1] + video.samples[video.samples.length - 1].duration / ts : 0;
  const out = [];
  for (const c of clips) {
    const i = firstAtOrAfter(c.s);
    const j = firstAtOrAfter(c.e);
    if (j <= i) continue;
    out.push({ s: pts[i], e: j < pts.length ? pts[j] : end });
  }
  return out;
}

async function waitQueue(getSize, limit, signal) {
  while (getSize() > limit) {
    if (signal && signal.aborted) throw abortErr();
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------- Audio ----------

// Junta los pedazos del audio decodificado con un fundido cortito en cada unión (sin "clicks").
function buildPcm(audioBuffer, clips) {
  const sr = audioBuffer.sampleRate;
  const chans = audioBuffer.numberOfChannels;
  const ranges = clips.map((c) => [Math.round(c.s * sr), Math.round(c.e * sr)]);
  const len = ranges.reduce((a, [s, e]) => a + Math.max(0, Math.min(e, audioBuffer.length) - s), 0);
  const out = [];
  const fade = Math.round(sr * 0.004);
  for (let ch = 0; ch < chans; ch++) {
    const src = audioBuffer.getChannelData(ch);
    const dst = new Float32Array(len);
    let pos = 0;
    for (const [s, e0] of ranges) {
      const e = Math.min(e0, src.length);
      if (e <= s) continue;
      dst.set(src.subarray(s, e), pos);
      const n = e - s;
      const f = Math.min(fade, n >> 1);
      for (let i = 0; i < f; i++) {
        const g = i / f;
        dst[pos + i] *= g;
        dst[pos + n - 1 - i] *= g;
      }
      pos += n;
    }
    out.push(dst);
  }
  return { channels: out, sampleRate: sr, length: len };
}

async function encodeAudioAac(pcm, config, muxer, signal) {
  let error = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (e) => { error = e; },
  });
  enc.configure(config);
  const frame = 1024 * 4;
  const chans = pcm.channels.length;
  for (let pos = 0; pos < pcm.length; pos += frame) {
    if (signal && signal.aborted) throw abortErr();
    if (error) throw error;
    const n = Math.min(frame, pcm.length - pos);
    const data = new Float32Array(n * chans);
    for (let c = 0; c < chans; c++) data.set(pcm.channels[c].subarray(pos, pos + n), c * n);
    const ad = new AudioData({
      format: 'f32-planar', sampleRate: pcm.sampleRate, numberOfFrames: n,
      numberOfChannels: chans, timestamp: Math.round((pos / pcm.sampleRate) * 1e6), data,
    });
    enc.encode(ad);
    ad.close();
    await waitQueue(() => enc.encodeQueueSize, 20, signal);
  }
  await enc.flush();
  enc.close();
  if (error) throw error;
}

// Sin codificador de audio: copia los paquetes AAC originales de cada pedazo.
async function copyAudioAac(file, audio, clips, muxer, signal) {
  const ts = audio.timescale;
  const meta = {
    decoderConfig: {
      codec: audio.codec, sampleRate: audio.sampleRate,
      numberOfChannels: audio.channels, description: audio.description,
    },
  };
  // Cada pedazo de audio se ubica donde empieza su pedazo de video, así los
  // redondeos (un paquete AAC dura ~21 ms) no se acumulan de un corte al otro.
  let clipStart = 0;  // inicio del pedazo en el video final (s)
  let lastEnd = 0;    // fin del último paquete escrito (s)
  let first = true;
  for (const c of clips) {
    const picked = audio.samples.filter((s) => {
      const mid = (s.cts + s.duration / 2) / ts;
      return mid >= c.s && mid < c.e;
    });
    if (first && picked.length) {
      // El decodificador AAC entrega el sonido con un paquete (~21 ms) de retraso:
      // se agrega el paquete anterior al principio para compensarlo.
      const k = audio.samples.indexOf(picked[0]);
      if (k > 0) {
        picked.unshift(audio.samples[k - 1]);
        clipStart += audio.samples[k - 1].duration / ts; // todo el audio corre un paquete más tarde
      }
    }
    for (let i = 0; i < picked.length; i += 200) {
      if (signal && signal.aborted) throw abortErr();
      const group = picked.slice(i, i + 200);
      const datas = await readSamples(file, group);
      group.forEach((s, k) => {
        const dur = s.duration / ts;
        const want = clipStart + (s.cts / ts - c.s);
        if (want < lastEnd - dur / 2) return; // se superpondría con el anterior
        const at = Math.max(want, lastEnd);
        muxer.addAudioChunkRaw(datas[k], 'key', Math.round(at * 1e6), Math.round(dur * 1e6), first ? meta : undefined);
        first = false;
        lastEnd = at + dur;
      });
    }
    clipStart += c.e - c.s;
  }
}

// ---------- Exportación principal ----------

export async function exportWebCodecs({ file, media, audioBuffer, clips, height = 1920, drawOverlays, onProgress, signal }) {
  const video = media.video;
  if (!video) throw new Error('El archivo no tiene video.');
  const H = height;
  const W = Math.round((H * 9) / 16 / 2) * 2;
  const snapped = snapClips(clips, video);
  if (!snapped.length) throw new Error('No quedó nada para exportar.');
  const total = snapped.reduce((a, c) => a + (c.e - c.s), 0);

  const bitrate = H >= 1920 ? (total > 150 ? 6e6 : 8e6) : 4e6;
  const vConfig = await pickVideoConfig(W, H, bitrate);

  const decConfig = {
    codec: video.codec,
    codedWidth: video.codedWidth,
    codedHeight: video.codedHeight,
    ...(video.description ? { description: video.description } : {}),
  };
  const decSupport = await VideoDecoder.isConfigSupported(decConfig).catch(() => ({ supported: false }));
  if (!decSupport.supported) throw new Error('Este celular no puede leer el formato del video (' + video.codec + ').');

  // Audio: AAC recodificado si se puede; si no, copia de los paquetes originales.
  let audioMode = null;
  let aConfig = null;
  if (audioBuffer) {
    aConfig = await pickAudioEncoder(audioBuffer.sampleRate, Math.min(2, audioBuffer.numberOfChannels));
    if (aConfig) audioMode = 'encode';
  }
  if (!audioMode && media.audio && media.audio.codec.startsWith('mp4a') && media.audio.description) audioMode = 'copy';

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: W, height: H, frameRate: 30 },
    ...(audioMode === 'encode' ? { audio: { codec: aConfig.codec === 'opus' ? 'opus' : 'aac', numberOfChannels: aConfig.numberOfChannels, sampleRate: aConfig.sampleRate } } : {}),
    ...(audioMode === 'copy' ? { audio: { codec: 'aac', numberOfChannels: media.audio.channels, sampleRate: media.audio.sampleRate } } : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'cross-track-offset',
  });

  // --- audio primero (es rápido) ---
  if (audioMode === 'encode') {
    const pcm = buildPcm(audioBuffer, snapped);
    if (pcm.channels.length > 2) pcm.channels.length = 2;
    await encodeAudioAac(pcm, aConfig, muxer, signal);
  } else if (audioMode === 'copy') {
    await copyAudioAac(file, media.audio, snapped, muxer, signal);
  }
  onProgress && onProgress(0.02);

  // --- video ---
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false });

  let encError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { encError = e; },
  });
  encoder.configure(vConfig);

  const ts = video.timescale;
  let done = 0;            // segundos de video final ya hechos
  let lastKey = -Infinity; // último cuadro clave (tiempo de salida)
  let current = null;      // pedazo en curso
  let decError = null;
  let lastOutUs = -1;

  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        const t = frame.timestamp / 1e6;
        const c = current;
        if (!c || t < c.s - 1e-4 || t >= c.e - 1e-4) return;
        const outT = done + (t - c.s);
        let outUs = Math.round(outT * 1e6);
        if (outUs <= lastOutUs) outUs = lastOutUs + 1;
        lastOutUs = outUs;
        drawFrameCover(ctx, frame, frame.displayWidth, frame.displayHeight, video.rotation, W, H);
        drawOverlays && drawOverlays(ctx, W, H, outT);
        const durUs = frame.duration || Math.round(1e6 / 30);
        const vf = new VideoFrame(canvas, { timestamp: outUs, duration: durUs });
        const key = outT - lastKey >= 2;
        if (key) lastKey = outT;
        encoder.encode(vf, { keyFrame: key });
        vf.close();
        onProgress && onProgress(0.02 + 0.97 * Math.min(1, outT / total));
      } catch (e) {
        decError = e;
      } finally {
        frame.close();
      }
    },
    error: (e) => { decError = e; },
  });
  decoder.configure(decConfig);

  const samples = video.samples; // en orden de decodificación
  for (const c of snapped) {
    if (signal && signal.aborted) throw abortErr();
    current = c;
    // empezar en el último cuadro clave anterior al inicio del pedazo
    let k = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].sync && samples[i].cts / ts <= c.s + 1e-4) k = i;
      if (samples[i].dts / ts > c.s + 1) break;
    }
    // y seguir hasta pasar el final (con margen por los cuadros B)
    let end = k;
    while (end < samples.length && samples[end].dts / ts < c.e + 0.5) end++;

    for (let i = k; i < end; i += 30) {
      const group = samples.slice(i, Math.min(end, i + 30));
      const datas = await readSamples(file, group);
      for (let g = 0; g < group.length; g++) {
        if (signal && signal.aborted) throw abortErr();
        if (decError) throw decError;
        if (encError) throw encError;
        const s = group[g];
        decoder.decode(new EncodedVideoChunk({
          type: s.sync ? 'key' : 'delta',
          timestamp: Math.round((s.cts / ts) * 1e6),
          duration: Math.round((s.duration / ts) * 1e6),
          data: datas[g],
        }));
        await waitQueue(() => decoder.decodeQueueSize + encoder.encodeQueueSize, 6, signal);
      }
    }
    await decoder.flush();
    if (decError) throw decError;
    done += c.e - c.s;
  }

  await encoder.flush();
  if (encError) throw encError;
  decoder.close();
  encoder.close();
  muxer.finalize();
  onProgress && onProgress(1);
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

// ---------- Respaldo: reproducir y grabar ----------

function pickMime() {
  const options = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4',
    'video/webm;codecs=vp9,opus', 'video/webm',
  ];
  for (const m of options) if (MediaRecorder.isTypeSupported(m)) return m;
  return '';
}

function once(el, event) {
  return new Promise((resolve, reject) => {
    const ok = () => { el.removeEventListener('error', bad); resolve(); };
    const bad = () => { el.removeEventListener(event, ok); reject(new Error('Error al leer el video')); };
    el.addEventListener(event, ok, { once: true });
    el.addEventListener('error', bad, { once: true });
  });
}

// Debe llamarse directo desde el toque del botón (requisito del iPhone).
export function exportRecorder({ url, clips, height = 1920, drawOverlays, onProgress, signal }) {
  const H = height;
  const W = Math.round((H * 9) / 16);
  const v = document.createElement('video');
  v.src = url;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.preload = 'auto';
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
  document.body.appendChild(v);
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  ac.resume();
  const src = ac.createMediaElementSource(v);
  const dest = ac.createMediaStreamDestination();
  src.connect(dest);
  const unlock = v.play().then(() => v.pause()).catch(() => {});

  return (async () => {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const mime = pickMime();
    const stream = canvas.captureStream(30);
    for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
    const total = clips.reduce((a, c) => a + (c.e - c.s), 0);
    const rec = new MediaRecorder(stream, {
      ...(mime ? { mimeType: mime } : {}),
      videoBitsPerSecond: H >= 1920 ? 8e6 : 4e6,
      audioBitsPerSecond: 160000,
    });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { rec.onstop = resolve; });
    const cleanup = () => {
      try { v.pause(); } catch (e) {}
      v.removeAttribute('src');
      v.load();
      v.remove();
      for (const t of stream.getTracks()) t.stop();
      ac.close && ac.close();
    };
    try {
      await unlock;
      if (!v.videoWidth) await once(v, 'loadedmetadata');
      let done = 0;
      for (const clip of clips) {
        if (signal && signal.aborted) throw abortErr();
        v.currentTime = clip.s;
        await once(v, 'seeked');
        const draw = () => {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, W, H);
          const scale = Math.max(W / v.videoWidth, H / v.videoHeight);
          const dw = v.videoWidth * scale, dh = v.videoHeight * scale;
          ctx.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
          const outT = done + Math.max(0, v.currentTime - clip.s);
          drawOverlays && drawOverlays(ctx, W, H, outT);
          return outT;
        };
        draw();
        const playing = once(v, 'playing');
        await v.play();
        await playing.catch(() => {});
        if (rec.state === 'inactive') rec.start(1000);
        else if (rec.state === 'paused') rec.resume();
        await new Promise((resolve, reject) => {
          const tick = () => {
            if (signal && signal.aborted) return reject(abortErr());
            const outT = draw();
            onProgress && onProgress(Math.min(1, outT / total));
            if (v.currentTime >= clip.e - 0.02 || v.ended) resolve();
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        if (rec.state === 'recording') rec.pause();
        v.pause();
        done += clip.e - clip.s;
      }
      if (rec.state !== 'inactive') rec.stop();
      await stopped;
      const type = (mime || chunks[0]?.type || 'video/mp4').split(';')[0];
      return new Blob(chunks, { type });
    } catch (err) {
      if (rec.state !== 'inactive') rec.stop();
      throw err;
    } finally {
      cleanup();
    }
  })();
}
