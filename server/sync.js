/** Regras puras do progresso. O horário mais novo de cada marca ganha. */

export function clampLevel(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return 1;
  return Math.min(245, Math.max(1, n));
}

export function maxLevel(a, b) {
  return Math.max(clampLevel(a), clampLevel(b));
}

function stampOf(mark) {
  return typeof mark.at === "string" ? mark.at : "";
}

/** @param {{id:string,done:boolean,at:string}[]} current @param {{id:string,done:boolean,at:string}[]} incoming */
export function mergeMarks(current, incoming) {
  const map = new Map();
  for (const mark of current || []) {
    if (!mark || !mark.id) continue;
    map.set(String(mark.id), { id: String(mark.id), done: !!mark.done, at: stampOf(mark) });
  }
  for (const mark of incoming || []) {
    if (!mark || !mark.id) continue;
    const next = { id: String(mark.id), done: !!mark.done, at: stampOf(mark) };
    const prev = map.get(next.id);
    if (!prev || next.at >= prev.at) map.set(next.id, next);
  }
  return [...map.values()];
}

/** Junta o que está marcado nos dois lados. Não desmarca o que a conta já tem. */
export function unionChecked(current, incomingDone, at) {
  const map = new Map(mergeMarks(current, []).map((mark) => [mark.id, mark]));
  const stamp = at || new Date().toISOString();
  for (const [id, value] of Object.entries(incomingDone || {})) {
    if (!value) continue;
    const prev = map.get(id);
    if (!prev || !prev.done) map.set(id, { id, done: true, at: stamp });
  }
  return [...map.values()];
}

/** @param {{id:string,body:string,at:string}[]} current @param {{id:string,body:string,at:string}[]} incoming */
export function mergeNotes(current, incoming) {
  const map = new Map();
  for (const note of current || []) {
    if (!note || !note.id) continue;
    map.set(String(note.id), { id: String(note.id), body: String(note.body || ""), at: stampOf(note) });
  }
  for (const note of incoming || []) {
    if (!note || !note.id) continue;
    const next = { id: String(note.id), body: String(note.body || ""), at: stampOf(note) };
    const prev = map.get(next.id);
    if (!prev || next.at >= prev.at) {
      if (!next.body) map.delete(next.id);
      else map.set(next.id, next);
    }
  }
  return [...map.values()];
}

export function isStale(baseRevision, currentRevision) {
  return Number(baseRevision) !== Number(currentRevision);
}
