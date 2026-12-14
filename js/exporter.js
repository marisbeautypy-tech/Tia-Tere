// Exportación: reproduce los pedazos en orden, los dibuja en un canvas vertical
// con el título encima y graba el resultado (imagen + sonido) con MediaRecorder.

import { drawTitle, titleVisible } from './title.js';

function pickMime() {
  const options = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  if (!window.MediaRecorder) return null;
  for (const m of options) if (MediaRecorder.isTypeSupported(m)) return m;
  return '';
}

export function canExport() {
  return !!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream);
}

function once(el, event) {
  return new Promise((resolve, reject) => {
    const ok = () => { el.removeEventListener('error', bad); resolve(); };
    const bad = () => { el.removeEventListener(event, ok); reject(new Error('Error al leer el video')); };
    el.addEventListener(event, ok, { once: true });
    el.addEventListener('error', bad, { once: true });
  });
}

function drawCover(ctx, v, W, H) {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return;
  const scale = Math.max(W / vw, H / vh);
  const dw = vw * scale, dh = vh * scale;
  ctx.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

// IMPORTANTE: llamar directamente desde el toque del botón (el iPhone exige
// que el primer play() del video y del audio salga de un toque del usuario).
export function exportVideo({ url, clips, title, height = 1920, onProgress, signal }) {
  const H = height;
  const W = Math.round((H * 9) / 16);

  // --- parte sincrónica: "desbloquear" video y audio con el toque ---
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
    if (mime === null) throw new Error('Este navegador no puede grabar video.');
    const stream = canvas.captureStream(30);
    for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);

    const total = clips.reduce((a, c) => a + (c.e - c.s), 0);
    const pixels = W * H;
    const bitrate = pixels >= 1080 * 1920 ? (total > 150 ? 6e6 : 8e6) : 4e6;
    const rec = new MediaRecorder(stream, {
      ...(mime ? { mimeType: mime } : {}),
      videoBitsPerSecond: bitrate,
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
      for (let i = 0; i < clips.length; i++) {
        if (signal && signal.aborted) throw new DOMException('cancelado', 'AbortError');
        const clip = clips[i];
        v.currentTime = clip.s;
        await once(v, 'seeked');

        const draw = () => {
          drawCover(ctx, v, W, H);
          const outT = done + Math.max(0, v.currentTime - clip.s);
          if (titleVisible(title, outT)) drawTitle(ctx, W, H, title);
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
            if (signal && signal.aborted) return reject(new DOMException('cancelado', 'AbortError'));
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
      onProgress && onProgress(1);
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
