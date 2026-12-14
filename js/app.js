import { COLOR_CYCLE, DEFAULT_TITLE, drawTitle, titleVisible, tokenize } from './title.js';
import { MAX_DECODE_BYTES, analyzeByDecoding, analyzeByPlaying, cutSilences, findSilences } from './silence.js';
import { canExport, exportVideo } from './exporter.js';

const $ = (id) => document.getElementById(id);

// ---------------- Estado ----------------
let file = null;
let url = null;
let duration = 0;
let clips = [];            // [{id, s, e}] pedazos del video original, en el orden final
let history = [];          // para Deshacer
let selectedId = null;
let curIdx = 0;            // pedazo que se está reproduciendo
let analysis = null;       // volumen del audio (para silencios)
let silenceBase = null;    // pedazos antes del último "Quitar silencios" (para reintentar)
let nextId = 1;
const newId = () => nextId++;

const title = loadTitle();

function loadTitle() {
  try {
    const saved = JSON.parse(localStorage.getItem('tt-title') || 'null');
    return { ...DEFAULT_TITLE, ...(saved || {}) };
  } catch (e) {
    return { ...DEFAULT_TITLE };
  }
}
function saveTitle() {
  localStorage.setItem('tt-title', JSON.stringify(title));
}

// ---------------- Utilidades ----------------
const fmt = (t) => {
  t = Math.max(0, t);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};
const fmt1 = (t) => (t < 10 ? t.toFixed(1) : Math.round(t)) + ' s';
const total = () => clips.reduce((a, c) => a + (c.e - c.s), 0);
const outStart = (idx) => clips.slice(0, idx).reduce((a, c) => a + (c.e - c.s), 0);

function pushHistory() {
  history.push(JSON.stringify(clips));
  if (history.length > 60) history.shift();
}

// ---------------- Cargar video ----------------
const preview = $('preview');
const stage = $('stage');
const overlay = $('overlay');

async function loadFile(f) {
  if (!f) return;
  if (url) URL.revokeObjectURL(url);
  file = f;
  url = URL.createObjectURL(f);
  analysis = null;
  analyzeFallbackNext = false;
  silenceBase = null;
  history = [];
  $('silenceStatus').textContent = '';
  $('exportStatus').textContent = '';
  $('resultBox').hidden = true;
  thumbs.clear();

  preview.src = url;
  preview.load();
  await new Promise((resolve) => {
    preview.onloadedmetadata = resolve;
    preview.onerror = () => {
      alert('No se pudo abrir este video. Probá con otro.');
      resolve();
    };
  });
  duration = preview.duration || 0;
  clips = [{ id: newId(), s: 0, e: duration }];
  selectedId = clips[0].id;
  curIdx = 0;

  $('emptyState').hidden = true;
  $('editor').hidden = false;
  $('changeVideoBtn').hidden = false;
  renderAll();
}

$('fileInput').addEventListener('change', (e) => loadFile(e.target.files[0]));
$('fileInput2').addEventListener('change', (e) => loadFile(e.target.files[0]));

// ---------------- Vista previa ----------------
let playing = false;

function srcTimeToOut() {
  const c = clips[curIdx];
  if (!c) return 0;
  return outStart(curIdx) + Math.min(c.e - c.s, Math.max(0, preview.currentTime - c.s));
}

function seekOut(t) {
  let acc = 0;
  for (let i = 0; i < clips.length; i++) {
    const d = clips[i].e - clips[i].s;
    if (t < acc + d || i === clips.length - 1) {
      curIdx = i;
      preview.currentTime = clips[i].s + Math.min(d - 0.01, Math.max(0, t - acc));
      return;
    }
    acc += d;
  }
}

function play() {
  if (!clips.length) return;
  const c = clips[curIdx] || clips[0];
  if (!clips[curIdx]) curIdx = 0;
  if (preview.currentTime < c.s || preview.currentTime >= c.e - 0.03) preview.currentTime = c.s;
  preview.play().then(() => {
    playing = true;
    stage.classList.add('playing');
    requestAnimationFrame(loop);
  }).catch(() => {});
}

function pause() {
  playing = false;
  preview.pause();
  stage.classList.remove('playing');
  drawOverlay();
}

function loop() {
  if (!playing) return;
  const c = clips[curIdx];
  if (!c) { pause(); return; }
  if (preview.currentTime >= c.e - 0.02 || preview.ended) {
    if (curIdx < clips.length - 1) {
      curIdx++;
      preview.currentTime = clips[curIdx].s;
    } else {
      pause();
      curIdx = 0;
      preview.currentTime = clips[0].s;
    }
  }
  updateScrub();
  drawOverlay();
  updatePlayhead();
  requestAnimationFrame(loop);
}

$('playBtn').addEventListener('click', () => (playing ? pause() : play()));
stage.addEventListener('click', (e) => { if (e.target === preview && playing) pause(); });

$('scrubber').addEventListener('input', (e) => {
  if (playing) pause();
  seekOut((e.target.value / 1000) * total());
});
preview.addEventListener('seeked', () => { updateScrub(); drawOverlay(); updatePlayhead(); });

function updateScrub() {
  const t = srcTimeToOut();
  const tot = total();
  $('timeNow').textContent = fmt(t);
  $('timeTotal').textContent = fmt(tot);
  if (document.activeElement !== $('scrubber')) $('scrubber').value = tot ? Math.round((t / tot) * 1000) : 0;
}

function drawOverlay() {
  const r = stage.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
  const ctx = overlay.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  if (titleVisible(title, srcTimeToOut())) drawTitle(ctx, w, h, title);
}
window.addEventListener('resize', drawOverlay);

// ---------------- Pestañas ----------------
document.querySelectorAll('.tabs button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.dataset.panel !== b.dataset.tab; });
    if (b.dataset.tab === 'cortes') renderTimeline();
  });
});

// ---------------- Silencios ----------------
const sens = $('sensitivity');
const minPause = $('minPause');
function silenceLabels() {
  $('sensOut').textContent = `${sens.value}%`;
  $('pauseOut').textContent = `${(minPause.value / 100).toFixed(2)} s`;
}
sens.addEventListener('input', silenceLabels);
minPause.addEventListener('input', silenceLabels);
silenceLabels();

// Si la forma rápida falla, el próximo toque analiza reproduciendo el video.
let analyzeFallbackNext = false;

$('silenceBtn').addEventListener('click', async () => {
  const btn = $('silenceBtn');
  const status = $('silenceStatus');
  if (!file) return;
  btn.disabled = true;
  try {
    if (!analysis) {
      if (playing) pause();
      if (file.size > MAX_DECODE_BYTES || analyzeFallbackNext) {
        // analyzeByPlaying arranca sin esperar nada, dentro del toque (requisito del iPhone).
        status.textContent = 'Escuchando el audio…';
        analysis = await analyzeByPlaying(url, (p) => { status.textContent = `Escuchando el audio… ${Math.round(p * 100)}%`; });
      } else {
        status.textContent = 'Analizando el audio…';
        try {
          analysis = await analyzeByDecoding(file);
        } catch (e) {
          console.error(e);
          analyzeFallbackNext = true;
          status.textContent = 'No pude leer el audio de golpe. Tocá “Quitar silencios” otra vez y lo analizo reproduciéndolo (tarda la mitad de lo que dura el video).';
          return;
        }
      }
    }
    applySilences();
  } catch (e) {
    console.error(e);
    status.textContent = 'Hubo un problema analizando el audio: ' + (e.message || e);
  } finally {
    btn.disabled = false;
  }
});

function applySilences() {
  if (!analysis) return;
  const sil = findSilences(analysis, {
    sensitivity: sens.value / 100,
    minPause: minPause.value / 100,
  });
  // Si lo último que hiciste fue quitar silencios, se recalcula desde antes de eso.
  const base = silenceBase || clips;
  if (!silenceBase) {
    pushHistory();
    silenceBase = clips.map((c) => ({ ...c }));
  }
  const before = base.reduce((a, c) => a + (c.e - c.s), 0);
  clips = cutSilences(base, sil, newId);
  if (!clips.length) clips = base.map((c) => ({ ...c, id: newId() }));
  const removed = before - total();
  selectedId = clips[0]?.id ?? null;
  curIdx = 0;
  if (clips[0]) preview.currentTime = clips[0].s;
  $('silenceStatus').textContent = removed > 0.05
    ? `Listo: se quitaron ${fmt1(removed)} de silencio. El video ahora dura ${fmt(total())}.`
    : 'No encontré silencios con esta configuración. Probá moviendo el control hacia “Agresivo”.';
  renderAll(true);
}

// Cualquier otra edición "fija" el resultado de quitar silencios.
function commitEdit() {
  silenceBase = null;
}

// ---------------- Cortes (línea de tiempo) ----------------
const timeline = $('timeline');
const PX_PER_SEC = 46;

function renderTimeline() {
  timeline.innerHTML = '';
  clips.forEach((c, i) => {
    const d = c.e - c.s;
    const el = document.createElement('div');
    el.className = 'clip' + (c.id === selectedId ? ' selected' : '');
    el.style.width = Math.max(40, Math.min(320, d * PX_PER_SEC)) + 'px';
    el.dataset.id = c.id;
    const lbl = document.createElement('div');
    lbl.className = 'lbl';
    lbl.textContent = `${i + 1} · ${fmt1(d)}`;
    el.appendChild(lbl);
    const thumb = thumbs.get(c.s, c.e);
    if (thumb) el.style.backgroundImage = `url(${thumb})`;
    else thumbs.request(c.s, c.e, () => renderTimelineThumbs());
    el.addEventListener('click', () => {
      selectedId = c.id;
      if (playing) pause();
      curIdx = i;
      preview.currentTime = c.s;
      renderTimeline();
      updateTools();
    });
    timeline.appendChild(el);
  });
  updatePlayhead();
  updateTools();
}

function renderTimelineThumbs() {
  for (const el of timeline.children) {
    const c = clips.find((x) => String(x.id) === el.dataset.id);
    if (!c || el.style.backgroundImage) continue;
    const t = thumbs.get(c.s, c.e);
    if (t) el.style.backgroundImage = `url(${t})`;
  }
}

function updatePlayhead() {
  if ($('editor').hidden || document.querySelector('[data-panel=cortes]').hidden) return;
  const c = clips[curIdx];
  timeline.querySelectorAll('.ph').forEach((p) => p.remove());
  if (!c) return;
  const el = timeline.querySelector(`[data-id="${c.id}"]`);
  if (!el) return;
  const ph = document.createElement('div');
  ph.className = 'ph';
  const frac = Math.min(1, Math.max(0, (preview.currentTime - c.s) / (c.e - c.s)));
  ph.style.left = `calc(${frac * 100}% - 1px)`;
  el.appendChild(ph);
  if (playing) {
    const tl = timeline.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (er.left < tl.left || er.right > tl.right) el.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
}

function selectedIndex() {
  return clips.findIndex((c) => c.id === selectedId);
}

function updateTools() {
  const i = selectedIndex();
  $('deleteBtn').disabled = i < 0 || clips.length <= 1;
  $('leftBtn').disabled = i <= 0;
  $('rightBtn').disabled = i < 0 || i >= clips.length - 1;
  $('undoBtn').disabled = !history.length;
  const c = clips[curIdx];
  const t = preview.currentTime;
  $('splitBtn').disabled = !c || t - c.s < 0.1 || c.e - t < 0.1;
}

$('splitBtn').addEventListener('click', () => {
  if (playing) pause();
  const c = clips[curIdx];
  const t = preview.currentTime;
  if (!c || t - c.s < 0.1 || c.e - t < 0.1) return;
  pushHistory(); commitEdit();
  const a = { id: newId(), s: c.s, e: t };
  const b = { id: newId(), s: t, e: c.e };
  clips.splice(curIdx, 1, a, b);
  selectedId = b.id;
  curIdx += 1;
  renderAll();
});

$('deleteBtn').addEventListener('click', () => {
  const i = selectedIndex();
  if (i < 0 || clips.length <= 1) return;
  if (playing) pause();
  pushHistory(); commitEdit();
  clips.splice(i, 1);
  const ni = Math.min(i, clips.length - 1);
  selectedId = clips[ni].id;
  curIdx = ni;
  preview.currentTime = clips[ni].s;
  renderAll();
});

function move(dir) {
  const i = selectedIndex();
  const j = i + dir;
  if (i < 0 || j < 0 || j >= clips.length) return;
  if (playing) pause();
  pushHistory(); commitEdit();
  [clips[i], clips[j]] = [clips[j], clips[i]];
  curIdx = j;
  preview.currentTime = clips[j].s;
  renderAll();
  timeline.querySelector(`[data-id="${selectedId}"]`)?.scrollIntoView({ inline: 'center', block: 'nearest' });
}
$('leftBtn').addEventListener('click', () => move(-1));
$('rightBtn').addEventListener('click', () => move(1));

$('undoBtn').addEventListener('click', () => {
  if (!history.length) return;
  if (playing) pause();
  clips = JSON.parse(history.pop());
  silenceBase = null;
  if (!clips.some((c) => c.id === selectedId)) selectedId = clips[0]?.id ?? null;
  curIdx = Math.max(0, clips.findIndex((c) => c.id === selectedId));
  if (clips[curIdx]) preview.currentTime = clips[curIdx].s;
  renderAll();
});

$('resetBtn').addEventListener('click', () => {
  if (!confirm('¿Volver al video original? Se pierden los cortes (podés usar Deshacer).')) return;
  if (playing) pause();
  pushHistory(); commitEdit();
  clips = [{ id: newId(), s: 0, e: duration }];
  selectedId = clips[0].id;
  curIdx = 0;
  preview.currentTime = 0;
  $('silenceStatus').textContent = '';
  renderAll();
});

preview.addEventListener('timeupdate', () => { if (!playing) updateTools(); });

// ---------------- Miniaturas ----------------
// Saca una foto del medio de cada pedazo con un segundo reproductor oculto.
const thumbs = (() => {
  const cache = new Map();
  const queue = [];
  let v = null;
  let busy = false;
  let broken = false;
  const key = (s, e) => ((s + e) / 2).toFixed(2);
  const canvas = document.createElement('canvas');
  canvas.width = 72; canvas.height = 128;

  async function work() {
    if (busy || broken) return;
    busy = true;
    while (queue.length) {
      const job = queue.shift();
      if (cache.has(job.k)) continue;
      try {
        if (!v || v.dataset.url !== url) {
          if (v) v.remove();
          v = document.createElement('video');
          v.muted = true;
          v.playsInline = true;
          v.setAttribute('playsinline', '');
          v.preload = 'auto';
          v.dataset.url = url;
          v.src = url;
          v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
          document.body.appendChild(v);
        }
        await new Promise((resolve, reject) => {
          const to = setTimeout(() => reject(new Error('timeout')), 4000);
          v.onseeked = () => { clearTimeout(to); resolve(); };
          v.onerror = () => { clearTimeout(to); reject(new Error('error')); };
          v.currentTime = job.t;
        });
        const ctx = canvas.getContext('2d');
        const vw = v.videoWidth, vh = v.videoHeight;
        const sc = Math.max(canvas.width / vw, canvas.height / vh);
        ctx.drawImage(v, (canvas.width - vw * sc) / 2, (canvas.height - vh * sc) / 2, vw * sc, vh * sc);
        cache.set(job.k, canvas.toDataURL('image/jpeg', 0.6));
        job.done();
      } catch (e) {
        if (e.message === 'timeout') { broken = true; break; } // este celular no deja; seguimos sin fotos
      }
    }
    busy = false;
  }

  return {
    get: (s, e) => cache.get(key(s, e)),
    request(s, e, done) {
      const k = key(s, e);
      if (cache.has(k) || queue.some((q) => q.k === k)) return;
      queue.push({ k, t: (s + e) / 2, done });
      work();
    },
    clear() { cache.clear(); queue.length = 0; },
  };
})();

// ---------------- Título ----------------
const titleText = $('titleText');
const chips = $('chips');

function renderChips() {
  chips.innerHTML = '';
  const lines = tokenize(title.text);
  lines.forEach((line, li) => {
    if (li > 0) {
      const br = document.createElement('div');
      br.className = 'br';
      chips.appendChild(br);
    }
    for (const w of line) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.textContent = w.word;
      const col = title.colors[w.index] || 'white';
      chip.style.color = { white: '#fff', yellow: '#FFD400', granate: '#7B1E2B' }[col];
      chip.addEventListener('click', () => {
        const cur = COLOR_CYCLE.indexOf(title.colors[w.index] || 'white');
        title.colors[w.index] = COLOR_CYCLE[(cur + 1) % COLOR_CYCLE.length];
        saveTitle();
        renderChips();
        drawOverlay();
      });
      chips.appendChild(chip);
    }
  });
}

function titleLabels() {
  $('sizeOut').textContent = `${Math.round(title.size * 1000)}`;
  $('posOut').textContent = `${Math.round(title.y * 100)}%`;
}

titleText.value = title.text;
$('titleSize').value = Math.round(title.size * 1000);
$('titlePos').value = Math.round(title.y * 100);
$('titleDur').value = String(title.duration);

titleText.addEventListener('input', () => {
  // Mantener los colores de las palabras que no cambiaron de lugar.
  const oldWords = tokenize(title.text).flat().map((w) => w.word);
  const newWords = tokenize(titleText.value).flat().map((w) => w.word);
  const oldColors = title.colors;
  const colors = [];
  newWords.forEach((w, i) => {
    if (oldWords[i] === w) colors[i] = oldColors[i];
    else {
      const j = oldWords.indexOf(w);
      colors[i] = j >= 0 ? oldColors[j] : oldColors[i];
    }
  });
  title.text = titleText.value;
  title.colors = colors;
  saveTitle();
  renderChips();
  drawOverlay();
});
$('titleSize').addEventListener('input', (e) => { title.size = e.target.value / 1000; saveTitle(); titleLabels(); drawOverlay(); });
$('titlePos').addEventListener('input', (e) => { title.y = e.target.value / 100; saveTitle(); titleLabels(); drawOverlay(); });
$('titleDur').addEventListener('change', (e) => { title.duration = Number(e.target.value); saveTitle(); drawOverlay(); });

// ---------------- Exportar ----------------
let abort = null;
let lastBlob = null;

$('exportBtn').addEventListener('click', () => {
  if (!clips.length) return;
  if (!canExport()) {
    $('exportStatus').textContent = 'Este navegador no puede exportar video. Abrí la app en Safari actualizado.';
    return;
  }
  if (playing) pause();
  abort = new AbortController();
  const status = $('exportStatus');
  const bar = $('progressBar');
  $('progressWrap').hidden = false;
  $('cancelBtn').hidden = false;
  $('resultBox').hidden = true;
  $('exportBtn').disabled = true;
  bar.style.width = '0%';
  status.textContent = 'Preparando…';
  const started = Date.now();
  let wakeLock = null;
  if (navigator.wakeLock) navigator.wakeLock.request('screen').then((w) => { wakeLock = w; }).catch(() => {});

  // Se llama directo desde el toque (necesario en iPhone).
  exportVideo({
    url,
    clips: clips.map((c) => ({ s: c.s, e: c.e })),
    title: { ...title, colors: [...title.colors] },
    height: Number($('quality').value) === 720 ? 1280 : 1920,
    signal: abort.signal,
    onProgress: (p) => {
      bar.style.width = `${Math.round(p * 100)}%`;
      const el = (Date.now() - started) / 1000;
      const left = p > 0.03 ? el / p - el : null;
      status.textContent = `Exportando… ${Math.round(p * 100)}%` + (left != null ? ` · faltan ~${fmt(left)}` : '');
    },
  }).then((blob) => {
    lastBlob = blob;
    const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
    const link = $('downloadLink');
    if (link.href) URL.revokeObjectURL(link.href);
    link.href = URL.createObjectURL(blob);
    link.download = `video-editado.${ext}`;
    status.textContent = `¡Listo! (${(blob.size / 1048576).toFixed(1)} MB). Tocá “Compartir / Guardar”.`;
    $('resultBox').hidden = false;
  }).catch((err) => {
    console.error(err);
    status.textContent = err.name === 'AbortError' ? 'Exportación cancelada.' : 'No se pudo exportar: ' + (err.message || err);
  }).finally(() => {
    $('progressWrap').hidden = true;
    $('cancelBtn').hidden = true;
    $('exportBtn').disabled = false;
    if (wakeLock) wakeLock.release().catch(() => {});
  });
});

$('cancelBtn').addEventListener('click', () => abort && abort.abort());

$('shareBtn').addEventListener('click', async () => {
  if (!lastBlob) return;
  const ext = lastBlob.type.includes('mp4') ? 'mp4' : 'webm';
  const f = new File([lastBlob], `video-editado.${ext}`, { type: lastBlob.type });
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch (e) { /* el usuario cerró el menú */ }
  } else {
    $('downloadLink').click();
  }
});

// ---------------- Render general ----------------
function renderAll() {
  updateScrub();
  drawOverlay();
  if (!document.querySelector('[data-panel=cortes]').hidden) renderTimeline();
  updateTools();
}

renderChips();
titleLabels();
// Esperar la letra para que el título se dibuje con Montserrat desde el principio.
document.fonts.load('900 40px Montserrat').then(() => { renderChips(); drawOverlay(); });
