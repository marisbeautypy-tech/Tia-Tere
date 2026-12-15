// Subtítulos: arma las "tarjetas" de pocas palabras en el tiempo del video final
// y las dibuja con la palabra que se está diciendo resaltada.

export const SUB_COLORS = {
  text: '#FFFFFF',
  stroke: '#000000',
  activeText: '#E8D5B5', // arena
  activeBox: '#7B1E2B',  // granate
};

export const DEFAULT_SUBS = {
  enabled: true,
  size: 0.068,     // alto de letra / ancho del video
  y: 0.70,         // posición (borde de arriba del bloque), fracción del alto
  maxWords: 4,     // palabras por tarjeta
};

// clips: [{s,e}] en orden final; words: [{id,text,s,e}] en tiempo del video original.
export function buildCues(clips, words, maxWords = 4) {
  const entries = [];
  let outStart = 0;
  const sorted = words.filter((w) => w.text && w.text.trim());
  for (const c of clips) {
    for (const w of sorted) {
      const mid = (w.s + w.e) / 2;
      if (mid < c.s || mid >= c.e) continue;
      entries.push({
        id: w.id,
        text: w.text.trim(),
        os: outStart + Math.max(0, w.s - c.s),
        oe: outStart + Math.min(c.e - c.s, w.e - c.s),
      });
    }
    outStart += c.e - c.s;
  }
  entries.sort((a, b) => a.os - b.os);

  const cues = [];
  let cur = null;
  for (const en of entries) {
    const prev = cur && cur.words[cur.words.length - 1];
    const chars = cur ? cur.words.reduce((a, w) => a + w.text.length + 1, 0) : 0;
    const breakHere = !cur
      || cur.words.length >= maxWords
      || chars + en.text.length > 22
      || en.os - prev.oe > 0.7
      || /[.?!…]$/.test(prev.text);
    if (breakHere) {
      cur = { words: [], s: en.os, e: en.oe };
      cues.push(cur);
    }
    cur.words.push(en);
    cur.e = en.oe;
  }
  // que cada tarjeta quede hasta que empiece la siguiente si la pausa es corta
  for (let i = 0; i < cues.length; i++) {
    const next = cues[i + 1];
    const hold = cues[i].e + 0.35;
    cues[i].e = next && next.s - cues[i].e <= 0.75 ? next.s : (next ? Math.min(hold, next.s) : hold);
  }
  return cues;
}

export function cueAt(cues, t) {
  let lo = 0, hi = cues.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (cues[m].e <= t) lo = m + 1;
    else if (cues[m].s > t) hi = m - 1;
    else return cues[m];
  }
  return null;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function drawSubtitles(ctx, W, H, cues, t, style) {
  const cue = cueAt(cues, t);
  if (!cue) return;
  let fs = W * style.size;
  const maxW = W * 0.86;
  ctx.font = `800 ${fs}px Montserrat`;
  let widest = 0;
  for (const w of cue.words) widest = Math.max(widest, ctx.measureText(w.text).width);
  if (widest > maxW) { fs *= maxW / widest; ctx.font = `800 ${fs}px Montserrat`; }
  const space = ctx.measureText(' ').width;

  // palabra activa: la última que ya empezó
  let active = null;
  for (const w of cue.words) if (w.os <= t + 0.02) active = w;

  const rows = [];
  let row = [], rowW = 0;
  for (const w of cue.words) {
    const ww = ctx.measureText(w.text).width;
    const add = row.length ? space + ww : ww;
    if (row.length && rowW + add > maxW) { rows.push({ words: row, width: rowW }); row = []; rowW = 0; }
    row.push({ ...w, width: ww });
    rowW += row.length > 1 ? space + ww : ww;
  }
  if (row.length) rows.push({ words: row, width: rowW });

  const lineH = fs * 1.3;
  const top = H * style.y;
  const placed = [];
  rows.forEach((r, i) => {
    let x = (W - r.width) / 2;
    const y = top + fs * 0.92 + i * lineH;
    for (const w of r.words) { placed.push({ ...w, x, y }); x += w.width + space; }
  });

  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  // recuadro granate detrás de la palabra activa
  const padX = fs * 0.2, padTop = fs * 0.86, padBottom = fs * 0.26;
  for (const p of placed) {
    if (!active || p.id !== active.id) continue;
    ctx.fillStyle = SUB_COLORS.activeBox;
    roundRect(ctx, p.x - padX, p.y - padTop, p.width + padX * 2, padTop + padBottom, fs * 0.18);
    ctx.fill();
  }
  // borde negro de las demás palabras
  ctx.strokeStyle = SUB_COLORS.stroke;
  ctx.lineWidth = fs * 0.2;
  for (const p of placed) if (!active || p.id !== active.id) ctx.strokeText(p.text, p.x, p.y);
  // relleno
  for (const p of placed) {
    ctx.fillStyle = active && p.id === active.id ? SUB_COLORS.activeText : SUB_COLORS.text;
    ctx.fillText(p.text, p.x, p.y);
  }
  ctx.restore();
}
