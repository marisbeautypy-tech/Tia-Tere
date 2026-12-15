// Silencios y borrados a partir de las palabras transcriptas.

// Silencios = espacios entre palabras más largos que minPause.
// Se deja un margen junto a la voz para no comerse el principio ni el final de las palabras.
export function silencesFromWords(words, duration, { minPause = 0.35, padBefore = 0.08, padAfter = 0.12 } = {}) {
  const ws = words.slice().sort((a, b) => a.s - b.s);
  const out = [];
  if (!ws.length) return out;
  if (ws[0].s - padBefore > 0.05) out.push({ s: 0, e: ws[0].s - padBefore });
  for (let i = 1; i < ws.length; i++) {
    const prevEnd = Math.max(...ws.slice(Math.max(0, i - 3), i).map((w) => w.e));
    const gap = ws[i].s - prevEnd;
    if (gap < minPause) continue;
    const s = prevEnd + padAfter;
    const e = ws[i].s - padBefore;
    if (e - s > 0.05) out.push({ s, e });
  }
  const last = ws[ws.length - 1];
  if (duration - (last.e + padAfter) > 0.05) out.push({ s: last.e + padAfter, e: duration });
  return out;
}

// Lo que hay que sacar del video para borrar las palabras elegidas
// (incluye la pausa que queda entre medio, para que no quede un hueco).
export function intervalsForWords(words, selectedIds, duration, margin = 0.04) {
  const ws = words.slice().sort((a, b) => a.s - b.s);
  const out = [];
  let i = 0;
  while (i < ws.length) {
    if (!selectedIds.has(ws[i].id)) { i++; continue; }
    let j = i;
    while (j + 1 < ws.length && selectedIds.has(ws[j + 1].id)) j++;
    const prev = ws[i - 1];
    const next = ws[j + 1];
    const s = prev ? Math.min(ws[i].s, prev.e + margin) : 0;
    const e = next ? Math.max(ws[j].e, next.s - margin) : duration;
    out.push({ s, e });
    i = j + 1;
  }
  return out;
}

// Saca intervalos [{s,e}] de cada pedazo, respetando el orden y lo que ya se borró.
export function cutIntervals(clips, intervals, newId) {
  const result = [];
  for (const c of clips) {
    let pieces = [{ s: c.s, e: c.e }];
    for (const iv of intervals) {
      if (iv.e <= c.s || iv.s >= c.e) continue;
      const next = [];
      for (const p of pieces) {
        if (iv.e <= p.s || iv.s >= p.e) { next.push(p); continue; }
        if (iv.s > p.s) next.push({ s: p.s, e: iv.s });
        if (iv.e < p.e) next.push({ s: iv.e, e: p.e });
      }
      pieces = next;
    }
    for (const p of pieces) if (p.e - p.s >= 0.08) result.push({ id: newId(), s: p.s, e: p.e });
  }
  return result;
}
