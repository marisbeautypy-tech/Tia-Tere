// Dibujo del título sobre un canvas. Se usa igual en la vista previa y al exportar,
// así lo que se ve en pantalla es exactamente lo que sale en el video.

export const COLORS = {
  white: '#FFFFFF',
  yellow: '#FFD400',
  granate: '#7B1E2B',
};
export const COLOR_CYCLE = ['white', 'yellow', 'granate'];

export const DEFAULT_TITLE = {
  text: '',
  colors: [],      // color de cada palabra, por número de palabra
  size: 0.085,     // alto de letra como fracción del ancho del video
  y: 0.12,         // posición del borde de arriba, fracción del alto
  duration: 0,     // segundos que se ve; 0 = todo el video
};

// Separa el texto en líneas y palabras, numerando las palabras en orden.
export function tokenize(text) {
  const lines = [];
  let index = 0;
  for (const raw of (text || '').split('\n')) {
    const words = raw.split(/\s+/).filter(Boolean).map((word) => ({ word, index: index++ }));
    lines.push(words);
  }
  return lines;
}

export function titleVisible(title, outTime) {
  if (!title.text || !title.text.trim()) return false;
  return !title.duration || outTime < title.duration;
}

export function drawTitle(ctx, W, H, title) {
  const lines = tokenize(title.text).filter((l) => l.length);
  if (!lines.length) return;

  const maxW = W * 0.88;
  let fs = W * title.size;
  ctx.font = `900 ${fs}px Montserrat`;

  // Si una palabra sola no entra en el ancho, achicamos la letra.
  let widest = 0;
  for (const l of lines) for (const w of l) widest = Math.max(widest, ctx.measureText(w.word).width);
  if (widest > maxW) {
    fs *= maxW / widest;
    ctx.font = `900 ${fs}px Montserrat`;
  }
  const space = ctx.measureText(' ').width;

  // Acomodar las palabras en renglones que entren en el ancho.
  const rows = [];
  for (const l of lines) {
    let row = [];
    let rowW = 0;
    for (const w of l) {
      const ww = ctx.measureText(w.word).width;
      const add = row.length ? space + ww : ww;
      if (row.length && rowW + add > maxW) {
        rows.push({ words: row, width: rowW });
        row = [];
        rowW = 0;
      }
      row.push({ ...w, width: ww });
      rowW += row.length > 1 ? space + ww : ww;
    }
    if (row.length) rows.push({ words: row, width: rowW });
  }

  const lineH = fs * 1.12;
  const top = H * title.y;
  const placed = [];
  rows.forEach((row, i) => {
    let x = (W - row.width) / 2;
    const y = top + fs * 0.92 + i * lineH;
    for (const w of row.words) {
      placed.push({ ...w, x, y });
      x += w.width + space;
    }
  });

  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  // Primero todos los bordes, después los rellenos, para que los bordes no tapen letras.
  ctx.strokeStyle = '#000';
  ctx.lineWidth = fs * 0.2;
  for (const p of placed) ctx.strokeText(p.word, p.x, p.y);

  for (const p of placed) {
    ctx.fillStyle = COLORS[title.colors[p.index]] || COLORS.white;
    ctx.fillText(p.word, p.x, p.y);
  }
  ctx.restore();
}
