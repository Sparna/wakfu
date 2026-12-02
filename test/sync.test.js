import assert from "node:assert/strict";
import test from "node:test";
import { isStale, maxLevel, mergeMarks, mergeNotes, unionChecked } from "../server/sync.js";

test("a marca mais nova ganha, inclusive para desmarcar", () => {
  const base = [{ id: "rii", done: true, at: "2024-01-02T00:00:00.000Z" }];
  const older = mergeMarks(base, [{ id: "rii", done: false, at: "2024-01-01T00:00:00.000Z" }]);
  assert.equal(older[0].done, true);
  const newer = mergeMarks(base, [{ id: "rii", done: false, at: "2024-06-01T00:00:00.000Z" }]);
  assert.equal(newer[0].done, false);
});

test("juntar soma as feitas e fica com o nível mais alto", () => {
  const current = [{ id: "rii", done: true, at: "2024-01-01T00:00:00.000Z" }];
  const marks = unionChecked(current, { astrub: true, rii: true });
  const ids = marks.filter((mark) => mark.done).map((mark) => mark.id).sort();
  assert.deepEqual(ids, ["astrub", "rii"]);
  assert.equal(maxLevel(12, 40), 40);
  assert.equal(maxLevel(300, 0), 245);
});

test("nota vazia mais nova apaga a anterior", () => {
  const notes = mergeNotes(
    [{ id: "rii", body: "lembrar o templo", at: "2024-01-01T00:00:00.000Z" }],
    [{ id: "rii", body: "", at: "2024-02-01T00:00:00.000Z" }]
  );
  assert.equal(notes.length, 0);
});

test("revisão diferente é conflito", () => {
  assert.equal(isStale(1, 2), true);
  assert.equal(isStale("3", 3), false);
});
