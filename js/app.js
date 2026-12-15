import { COLOR_CYCLE, COLORS, DEFAULT_TITLE, drawTitle, titleVisible, tokenize } from './title.js';
import { cutIntervals, intervalsForWords, silencesFromWords } from './silence.js';
import { canExportRecorder, canExportWebCodecs, exportRecorder, exportWebCodecs } from './exporter.js';
import { decodeAudio, parseMp4, toMono16k } from './media.js';
import { transcribe } from './transcribe.js';
import { DEFAULT_SUBS, buildCues, drawSubtitles } from './subtitles.js';

const $ = (id) => document.getElementById(id);

// ---------------- Estado ----------------
let file = null;
let url = null;
let duration = 0;
let media = null;          // índice del archivo (para exportar cuadro por cuadro)
let audioBuffer = null;    // audio decodificado (se carga cuando hace falta)
let words = [];            // [{id, text, s, e, edited}] en tiempo del video original
let clips = [];            // [{id, s, e}] pedazos del video original, en el orden final
let history = [];          // para Deshacer
let selectedId = null;     // pedazo elegido en la línea de tiempo
let selWords = new Set();  // palabras elegidas en la transcripción
let selAnchor = null;
let curIdx = 0;            // pedazo que se está reproduciendo
let silenceBase = null;    // pedazos antes del último "Quitar silencios" (para reintentar)
let busy = false;          // transcribiendo o exportando
let nextId = 1;
const newId = () => nextId++;

const title = load('tt-title', DEFAULT_TITLE);
const subs = load('tt-subs', DEFAULT_SUBS);

function load(key, defaults) {
  try { return { ...defaults, ...(JSON.parse(localStorage.getItem(key) || 'null') || {}) }; }
  catch (e) { return { ...defaults }; }
}
const saveTitle = () => localStorage.setItem('tt-title', JSON.stringify(title));
const saveSubs = () => localStorage.setItem('tt-subs', JSON.stringify(subs));

// ---------------- Utilidades ----------------
const fmt = (t) => {
  t = Math.max(0, t);
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
};
const fmt1 = (t) => (t < 10 ? t.toFixed(1) : Math.round(t)) + ' s';
const total = () => clips.reduce((a, c) => a + (c.e - c.s), 0);
const outStart = (idx) => clips.slice(0, idx).reduce((a, c) => a + (c.e - c.s), 0);
const isKept = (w) => { const m = (w.s + w.e) / 2; return clips.some((c) => m >= c.s && m < c.e); };

function pushHistory() {
  history.push(JSON.stringify({ clips, words }));
  if (history.length > 60) history.shift();
}

// ---------------- Cargar video ----------------
// Dos reproductores que se turnan: mientras uno muestra un pedazo, el otro ya
// espera en el principio del siguiente, así los cortes no se traban en la vista previa.
let preview = $('preview');
let standby = $('preview2');
let standbyFor = null; // inicio (s) del pedazo en el que está esperando el otro reproductor
const stage = $('stage');
const overlay = $('overlay');

async function loadFile(f) {
  if (!f || busy) return;
  if (url) URL.revokeObjectURL(url);
  file = f;
  url = URL.createObjectURL(f);
  media = null;
  audioBuffer = null;
  words = [];
  selWords = new Set();
  silenceBase = null;
  history = [];
  ['silenceStatus', 'exportStatus', 'asrStatus'].forEach((id) => { $(id).textContent = ''; });
  $('resultBox').hidden = true;
  $('asrStart').hidden = false;
  $('asrDone').hidden = true;
  thumbs.clear();

  preview.classList.add('on');
  standby.classList.remove('on');
  standby.src = url;
  standby.load();
  standbyFor = null;
  preview.src = url;
  preview.load();
  await new Promise((resolve) => {
    preview.onloadedmetadata = resolve;
    preview.onerror = () => { alert('No se pudo abrir este video. Probá con otro.'); resolve(); };
  });
  duration = preview.duration || 0;
  clips = [{ id: newId(), s: 0, e: duration }];
  selectedId = clips[0].id;
  curIdx = 0;

  $('emptyState').hidden = true;
  $('editor').hidden = false;
  $('changeVideoBtn').hidden = false;
  renderAll();

  parseMp4(f).then((m) => { if (file === f) media = m; })
    .catch((e) => { console.warn('No se pudo leer el índice del video:', e); });
}

$('fileInput').addEventListener('change', (e) => loadFile(e.target.files[0]));
$('fileInput2').addEventListener('change', (e) => loadFile(e.target.files[0]));

async function getAudio() {
  if (!audioBuffer) audioBuffer = await decodeAudio(file);
  return audioBuffer;
}

// ---------------- Título y subtítulos sobre el video ----------------
let cueCache = { key: '', cues: [] };
function getCues() {
  const key = JSON.stringify([clips, words.map((w) => [w.text, w.s, w.e]), subs.maxWords]);
  if (key !== cueCache.key) cueCache = { key, cues: buildCues(clips, words, subs.maxWords) };
  return cueCache.cues;
}

function makeOverlayDrawer() {
  const t = { ...title, colors: [...title.colors] };
  const s = { ...subs };
  const cues = getCues();
  return (ctx, W, H, outT) => {
    if (s.enabled && cues.length) drawSubtitles(ctx, W, H, cues, outT, s);
    if (titleVisible(t, outT)) drawTitle(ctx, W, H, t);
  };
}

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

function seekSource(t) {
  const i = clips.findIndex((c) => t >= c.s && t < c.e);
  if (i < 0) return;
  curIdx = i;
  preview.currentTime = t;
}

function play() {
  if (!clips.length) return;
  if (!clips[curIdx]) curIdx = 0;
  const c = clips[curIdx];
  if (preview.currentTime < c.s || preview.currentTime >= c.e - 0.03) preview.currentTime = c.s;
  if (!standby.dataset.unlocked) {
    // el iPhone sólo deja reproducir después si el primer play() sale de un toque
    standby.dataset.unlocked = '1';
    standby.muted = true;
    standby.play().then(() => { standby.pause(); standby.muted = false; prepareStandby(); }).catch(() => { standby.muted = false; });
  }
  prepareStandby();
  preview.play().then(() => {
    playing = true;
    stage.classList.add('playing');
    requestAnimationFrame(loop);
  }).catch(() => {});
}

function pause() {
  playing = false;
  preview.pause();
  standbyFor = null;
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
      const n = clips[curIdx];
      if (Math.abs(n.s - c.e) < 0.05) {
        // el pedazo siguiente empieza justo donde termina este: seguir de largo
      } else if (standbyFor === n.s && !standby.seeking && Math.abs(standby.currentTime - n.s) < 0.06) {
        const old = preview;
        preview = standby;
        standby = old;
        preview.play().catch(() => {});
        old.pause();
        preview.classList.add('on');
        old.classList.remove('on');
        standbyFor = null;
      } else {
        preview.currentTime = n.s;
      }
      prepareStandby();
    } else {
      pause();
      curIdx = 0;
      preview.currentTime = clips[0].s;
    }
  }
  updateScrub();
  drawOverlay();
  updatePlayhead();
  markNowWord();
  requestAnimationFrame(loop);
}

function prepareStandby() {
  const n = clips[curIdx + 1];
  if (!n || !standby.dataset.unlocked) { standbyFor = null; return; }
  if (standbyFor === n.s) return;
  standbyFor = n.s;
  standby.pause();
  standby.currentTime = n.s;
}

$('playBtn').addEventListener('click', () => (playing ? pause() : play()));
stage.addEventListener('click', (e) => { if (e.target.tagName === 'VIDEO' && playing) pause(); });

$('scrubber').addEventListener('input', (e) => {
  if (playing) pause();
  seekOut((e.target.value / 1000) * total());
});
for (const v of [preview, standby]) {
  v.addEventListener('seeked', () => { if (v === preview) { updateScrub(); drawOverlay(); updatePlayhead(); markNowWord(); } });
  v.addEventListener('timeupdate', () => { if (v === preview && !playing) updateTools(); });
}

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
  makeOverlayDrawer()(ctx, w, h, srcTimeToOut());
}
window.addEventListener('resize', drawOverlay);

// ---------------- Pestañas ----------------
document.querySelectorAll('.tabs button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.dataset.panel !== b.dataset.tab; });
    if (b.dataset.tab === 'cortes') renderTimeline();
    if (b.dataset.tab === 'texto') renderWords();
  });
});

// ---------------- Transcripción ----------------
$('asrModel').value = localStorage.getItem('tt-model') || 'base';
$('asrModel').addEventListener('change', (e) => localStorage.setItem('tt-model', e.target.value));

async function runTranscription() {
  if (!file || busy) return;
  if (playing) pause();
  busy = true;
  const status = $('asrStatus');
  const bar = $('asrProgress');
  $('transcribeBtn').disabled = true;
  $('asrProgressWrap').hidden = false;
  bar.style.width = '0%';
  const model = $('asrModel').value;
  try {
    status.textContent = 'Leyendo el audio…';
    const buf = await getAudio();
    const samples = await toMono16k(buf);
    const result = await transcribe(samples, {
      model,
      onStatus: (st) => {
        if (st.phase === 'download') {
          bar.style.width = `${Math.round(st.progress * 100)}%`;
          status.textContent = st.total
            ? `Descargando el programa de voz (sólo la primera vez)… ${Math.round(st.loaded / 1048576)} de ${Math.round(st.total / 1048576)} MB`
            : 'Preparando el programa de voz…';
        } else if (st.phase === 'transcribe') {
          bar.style.width = `${Math.round(st.progress * 100)}%`;
          const left = st.progress > 0.05 ? st.elapsed / st.progress - st.elapsed : null;
          status.textContent = `Escuchando y escribiendo… ${Math.round(st.progress * 100)}%` + (left != null ? ` · faltan ~${fmt(left)}` : '');
        }
      },
    });
    if (!result.length) {
      status.textContent = 'No encontré palabras en el video. ¿Tiene sonido?';
      return;
    }
    pushHistory();
    words = result;
    selWords = new Set();
    status.textContent = '';
    $('asrStart').hidden = true;
    $('asrDone').hidden = false;
    renderWords();
    renderAll();
  } catch (e) {
    console.error(e);
    status.textContent = 'No se pudo transcribir: ' + (e.message || e);
  } finally {
    busy = false;
    $('transcribeBtn').disabled = false;
    $('asrProgressWrap').hidden = true;
  }
}
$('transcribeBtn').addEventListener('click', runTranscription);
$('retranscribeBtn').addEventListener('click', () => {
  $('asrStart').hidden = false;
  $('asrDone').hidden = true;
});

// ---------------- Palabras ----------------
const wordsBox = $('words');
let wordEls = new Map();
let nowWordId = null;

function renderWords() {
  if ($('asrDone').hidden) return;
  wordsBox.innerHTML = '';
  wordEls = new Map();
  for (const w of words) {
    const el = document.createElement('span');
    el.className = 'w';
    const kept = isKept(w);
    if (!kept) el.classList.add('del');
    if (selWords.has(w.id)) el.classList.add('sel');
    if (w.edited) el.classList.add('edited');
    el.textContent = w.text || '·';
    el.addEventListener('click', () => tapWord(w));
    wordsBox.appendChild(el);
    wordsBox.appendChild(document.createTextNode(' '));
    wordEls.set(w.id, el);
  }
  nowWordId = null;
  markNowWord();
  updateWordTools();
}

function tapWord(w) {
  if (!isKept(w)) {
    $('silenceStatus').textContent = 'Esa palabra ya está borrada del video. Para recuperarla usá Deshacer.';
    return;
  }
  if (selWords.has(w.id)) {
    selWords.delete(w.id);
  } else if (selWords.size === 1 && selAnchor != null) {
    const a = words.findIndex((x) => x.id === selAnchor);
    const b = words.findIndex((x) => x.id === w.id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    for (let i = lo; i <= hi; i++) if (isKept(words[i])) selWords.add(words[i].id);
  } else {
    selWords.add(w.id);
    selAnchor = w.id;
  }
  if (selWords.size === 0) selAnchor = null;
  if (playing) pause();
  seekSource(w.s);
  for (const [id, el] of wordEls) el.classList.toggle('sel', selWords.has(id));
  updateWordTools();
}

function markNowWord() {
  if (!wordEls.size) return;
  const t = preview.currentTime;
  const w = words.find((x) => t >= x.s && t < x.e + 0.05);
  const id = w ? w.id : null;
  if (id === nowWordId) return;
  if (nowWordId != null) wordEls.get(nowWordId)?.classList.remove('now');
  nowWordId = id;
  if (id != null) {
    const el = wordEls.get(id);
    el?.classList.add('now');
    if (playing && el) {
      const br = wordsBox.getBoundingClientRect(), er = el.getBoundingClientRect();
      if (er.top < br.top || er.bottom > br.bottom) wordsBox.scrollTop += er.top - br.top - br.height / 2;
    }
  }
}

function updateWordTools() {
  $('delWordsBtn').disabled = selWords.size === 0;
  $('editWordBtn').disabled = selWords.size === 0;
  $('clearSelBtn').disabled = selWords.size === 0;
  $('undoBtn2').disabled = !history.length;
}

$('clearSelBtn').addEventListener('click', () => {
  selWords = new Set();
  selAnchor = null;
  renderWords();
});

$('delWordsBtn').addEventListener('click', () => {
  if (!selWords.size) return;
  if (playing) pause();
  pushHistory(); commitEdit();
  const ivs = intervalsForWords(words, selWords, duration);
  const next = cutIntervals(clips, ivs, newId);
  if (!next.length) { history.pop(); alert('No se puede borrar todo el video.'); return; }
  clips = next;
  selWords = new Set();
  selAnchor = null;
  selectedId = clips[0].id;
  curIdx = Math.min(curIdx, clips.length - 1);
  $('silenceStatus').textContent = `Borré ${ivs.length === 1 ? 'esa parte' : ivs.length + ' partes'}. El video ahora dura ${fmt(total())}.`;
  renderWords();
  renderAll();
});

$('editWordBtn').addEventListener('click', () => {
  if (!selWords.size) return;
  const chosen = words.filter((w) => selWords.has(w.id));
  const current = chosen.map((w) => w.text).filter(Boolean).join(' ');
  const val = prompt('Corregí el texto (sólo cambia el subtítulo, no el video):', current);
  if (val == null) return;
  pushHistory();
  words = words.map((w) => ({ ...w }));
  const ids = chosen.map((w) => w.id);
  ids.forEach((id, i) => {
    const w = words.find((x) => x.id === id);
    w.text = i === 0 ? val.trim() : '';
    w.edited = true;
  });
  selWords = new Set();
  selAnchor = null;
  renderWords();
  drawOverlay();
});

// ---------------- Quitar silencios ----------------
const minPause = $('minPause');
const pauseLabel = () => { $('pauseOut').textContent = `${(minPause.value / 100).toFixed(2)} s`; };
minPause.value = localStorage.getItem('tt-minpause') || 35;
minPause.addEventListener('input', () => { pauseLabel(); localStorage.setItem('tt-minpause', minPause.value); });
pauseLabel();

$('silenceBtn').addEventListener('click', () => {
  if (!words.length) return;
  if (playing) pause();
  const sil = silencesFromWords(words, duration, { minPause: minPause.value / 100 });
  // Si lo último que hiciste fue quitar silencios, se recalcula desde antes de eso.
  if (!silenceBase) {
    pushHistory();
    silenceBase = clips.map((c) => ({ ...c }));
  }
  const base = silenceBase;
  const before = base.reduce((a, c) => a + (c.e - c.s), 0);
  const next = cutIntervals(base, sil, newId);
  clips = next.length ? next : base.map((c) => ({ ...c, id: newId() }));
  const removed = before - total();
  selectedId = clips[0]?.id ?? null;
  curIdx = 0;
  if (clips[0]) preview.currentTime = clips[0].s;
  $('silenceStatus').textContent = removed > 0.05
    ? `Listo: saqué ${fmt1(removed)} de pausas. El video ahora dura ${fmt(total())}.`
    : 'No encontré pausas con esta configuración. Probá moviendo el control hacia “Más cortes”.';
  renderWords();
  renderAll();
});

// Cualquier otra edición "fija" el resultado de quitar silencios.
function commitEdit() { silenceBase = null; }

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

const selectedIndex = () => clips.findIndex((c) => c.id === selectedId);

function updateTools() {
  const i = selectedIndex();
  $('deleteBtn').disabled = i < 0 || clips.length <= 1;
  $('leftBtn').disabled = i <= 0;
  $('rightBtn').disabled = i < 0 || i >= clips.length - 1;
  $('undoBtn').disabled = !history.length;
  $('undoBtn2').disabled = !history.length;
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

function undo() {
  if (!history.length) return;
  if (playing) pause();
  const st = JSON.parse(history.pop());
  clips = st.clips;
  words = st.words;
  silenceBase = null;
  selWords = new Set();
  selAnchor = null;
  if (!clips.some((c) => c.id === selectedId)) selectedId = clips[0]?.id ?? null;
  curIdx = Math.max(0, clips.findIndex((c) => c.id === selectedId));
  if (clips[curIdx]) preview.currentTime = clips[curIdx].s;
  $('silenceStatus').textContent = '';
  renderWords();
  renderAll();
}
$('undoBtn').addEventListener('click', undo);
$('undoBtn2').addEventListener('click', undo);

$('resetBtn').addEventListener('click', () => {
  if (!confirm('¿Volver al video original? Se pierden los cortes (podés usar Deshacer).')) return;
  if (playing) pause();
  pushHistory(); commitEdit();
  clips = [{ id: newId(), s: 0, e: duration }];
  selectedId = clips[0].id;
  curIdx = 0;
  preview.currentTime = 0;
  $('silenceStatus').textContent = '';
  renderWords();
  renderAll();
});


// ---------------- Miniaturas ----------------
// Saca una foto del medio de cada pedazo con un segundo reproductor oculto.
const thumbs = (() => {
  const cache = new Map();
  const queue = [];
  let v = null;
  let working = false;
  let broken = false;
  const key = (s, e) => ((s + e) / 2).toFixed(2);
  const canvas = document.createElement('canvas');
  canvas.width = 72; canvas.height = 128;

  async function work() {
    if (working || broken) return;
    working = true;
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
        if (e.message === 'timeout') { broken = true; break; }
      }
    }
    working = false;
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
  tokenize(title.text).forEach((line, li) => {
    if (li > 0) {
      const br = document.createElement('div');
      br.className = 'br';
      chips.appendChild(br);
    }
    for (const w of line) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.textContent = w.word;
      chip.style.color = COLORS[title.colors[w.index] || 'white'];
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
  // Mantener los colores de las palabras que no cambiaron.
  const oldWords = tokenize(title.text).flat().map((w) => w.word);
  const newWords = tokenize(titleText.value).flat().map((w) => w.word);
  const oldColors = title.colors;
  title.colors = newWords.map((w, i) => {
    if (oldWords[i] === w) return oldColors[i];
    const j = oldWords.indexOf(w);
    return j >= 0 ? oldColors[j] : oldColors[i];
  });
  title.text = titleText.value;
  saveTitle();
  renderChips();
  drawOverlay();
});
$('titleSize').addEventListener('input', (e) => { title.size = e.target.value / 1000; saveTitle(); titleLabels(); drawOverlay(); });
$('titlePos').addEventListener('input', (e) => { title.y = e.target.value / 100; saveTitle(); titleLabels(); drawOverlay(); });
$('titleDur').addEventListener('change', (e) => { title.duration = Number(e.target.value); saveTitle(); drawOverlay(); });

// ---------------- Estilo de subtítulos ----------------
function subsLabels() {
  $('subSizeOut').textContent = `${Math.round(subs.size * 1000)}`;
  $('subPosOut').textContent = `${Math.round(subs.y * 100)}%`;
  $('subWordsOut').textContent = String(subs.maxWords);
}
$('subsOn').checked = subs.enabled;
$('subSize').value = Math.round(subs.size * 1000);
$('subPos').value = Math.round(subs.y * 100);
$('subWords').value = subs.maxWords;
$('subsOn').addEventListener('change', (e) => { subs.enabled = e.target.checked; saveSubs(); drawOverlay(); });
$('subSize').addEventListener('input', (e) => { subs.size = e.target.value / 1000; saveSubs(); subsLabels(); drawOverlay(); });
$('subPos').addEventListener('input', (e) => { subs.y = e.target.value / 100; saveSubs(); subsLabels(); drawOverlay(); });
$('subWords').addEventListener('input', (e) => { subs.maxWords = Number(e.target.value); saveSubs(); subsLabels(); drawOverlay(); });

// ---------------- Exportar ----------------
let abort = null;
let lastBlob = null;
let useRecorderNext = false;

function exportDone(blob) {
  lastBlob = blob;
  const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
  const link = $('downloadLink');
  if (link.href) URL.revokeObjectURL(link.href);
  link.href = URL.createObjectURL(blob);
  link.download = `video-editado.${ext}`;
  $('exportStatus').textContent = `¡Listo! (${(blob.size / 1048576).toFixed(1)} MB). Tocá “Compartir / Guardar”.`;
  $('resultBox').hidden = false;
}

$('exportBtn').addEventListener('click', () => {
  if (!clips.length || busy) return;
  const status = $('exportStatus');
  const webcodecs = media && canExportWebCodecs() && !useRecorderNext;
  if (!webcodecs && !canExportRecorder()) {
    status.textContent = 'Este navegador no puede exportar video. Abrí la app en Safari actualizado.';
    return;
  }
  if (playing) pause();
  busy = true;
  abort = new AbortController();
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

  const opts = {
    file, url, media,
    clips: clips.map((c) => ({ s: c.s, e: c.e })),
    height: Number($('quality').value) === 720 ? 1280 : 1920,
    drawOverlays: makeOverlayDrawer(),
    signal: abort.signal,
    onProgress: (p) => {
      bar.style.width = `${Math.round(p * 100)}%`;
      const el = (Date.now() - started) / 1000;
      const left = p > 0.05 ? el / p - el : null;
      status.textContent = `Exportando… ${Math.round(p * 100)}%` + (left != null ? ` · faltan ~${fmt(left)}` : '');
    },
  };

  // El método de respaldo tiene que arrancar dentro del toque (requisito del iPhone).
  const job = webcodecs
    ? getAudio().catch(() => null).then((ab) => exportWebCodecs({ ...opts, audioBuffer: ab }))
    : exportRecorder(opts);

  job.then(exportDone).catch((err) => {
    console.error(err);
    if (err.name === 'AbortError') status.textContent = 'Exportación cancelada.';
    else if (webcodecs && canExportRecorder()) {
      useRecorderNext = true;
      status.textContent = 'No se pudo con el método principal (' + (err.message || err) + '). Tocá “Exportar video” otra vez para usar el método de respaldo.';
    } else status.textContent = 'No se pudo exportar: ' + (err.message || err);
  }).finally(() => {
    busy = false;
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
subsLabels();
// Esperar la letra para que título y subtítulos se dibujen con Montserrat desde el principio.
Promise.all([document.fonts.load('900 40px Montserrat'), document.fonts.load('800 40px Montserrat')])
  .then(() => { renderChips(); drawOverlay(); });

// Para pruebas automáticas.
window.__tt = { get clips() { return clips; }, get words() { return words; }, get media() { return media; } };
