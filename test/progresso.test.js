import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCharacter, createUser, getCharacter, openDatabase, saveProgress } from "../server/db.js";
import { loadEnv } from "../server/env.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(path.join(root, ".env"));

async function withCharacter(fn) {
  const db = await openDatabase(process.env.DATABASE_URL, { schema: "t_" + crypto.randomBytes(4).toString("hex"), max: 4 });
  try {
    const user = await createUser(db, { id: crypto.randomUUID(), email: "ada@exemplo.com", displayName: "Ada" });
    const character = await createCharacter(db, { id: crypto.randomUUID(), userId: user.id, name: "Ada", className: "Cra", serverName: "", level: 10 });
    await fn(db, character);
  } finally {
    await db.close();
  }
}

const at = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

test("gravação por partes: só o que chegou muda, o resto fica", async () => {
  await withCharacter(async (db, character) => {
    await saveProgress(db, character, { mode: "patch", marks: [{ id: "a", done: true, at: at(1) }, { id: "b", done: true, at: at(1) }] });
    const { state } = await saveProgress(db, await getCharacter(db, character.id), { mode: "patch", marks: [{ id: "a", done: false, at: at(2) }] });
    const byId = Object.fromEntries(state.marks.map((mark) => [mark.id, mark.done]));
    assert.deepEqual(byId, { a: false, b: true });
    assert.equal(state.level, 10, "sem nível no envio, o nível não muda");
    assert.equal(state.revision, 2);

    const old = await saveProgress(db, character, { mode: "patch", marks: [{ id: "a", done: true, at: at(0) }] });
    assert.equal(old.state.marks.find((mark) => mark.id === "a").done, false, "marca mais velha não ganha");
  });
});

test("dois aparelhos salvando juntos: nenhum apaga o do outro", async () => {
  await withCharacter(async (db, character) => {
    const saves = [];
    for (let i = 0; i < 6; i++) {
      saves.push(saveProgress(db, character, { mode: "patch", marks: [{ id: "q" + i, done: true, at: at(i) }] }));
    }
    await Promise.all(saves);
    const { state } = await saveProgress(db, await getCharacter(db, character.id), { mode: "patch", marks: [] });
    assert.deepEqual(state.marks.map((mark) => mark.id).sort(), ["q0", "q1", "q2", "q3", "q4", "q5"]);
    assert.equal(state.revision, 7);
  });
});

test("anotação vazia mais nova apaga; união só acrescenta; troca total respeita a revisão", async () => {
  await withCharacter(async (db, character) => {
    await saveProgress(db, character, { mode: "patch", notes: [{ id: "n1", body: "lembrar", at: at(1) }, { id: "n2", body: "fica", at: at(1) }] });
    let { state } = await saveProgress(db, character, { mode: "patch", notes: [{ id: "n1", body: "", at: at(2) }] });
    assert.deepEqual(state.notes.map((note) => note.id), ["n2"]);

    await saveProgress(db, character, { mode: "patch", marks: [{ id: "x", done: false, at: at(5) }] });
    ({ state } = await saveProgress(db, character, { mode: "union", level: 5, marks: [{ id: "x", done: true, at: at(1) }, { id: "y", done: true, at: at(1) }] }));
    assert.deepEqual(state.marks.filter((mark) => mark.done).map((mark) => mark.id).sort(), ["x", "y"]);
    assert.equal(state.level, 10, "união não baixa o nível");

    const stale = await saveProgress(db, character, { mode: "replace", baseRevision: 0, marks: [], notes: [], level: 1 });
    assert.equal(stale.conflict, true);
    const fresh = await getCharacter(db, character.id);
    const replaced = await saveProgress(db, fresh, { mode: "replace", baseRevision: fresh.revision, marks: [{ id: "z", done: true, at: at(9) }], notes: [], level: 3 });
    assert.equal(replaced.conflict, false);
    assert.deepEqual(replaced.state.marks.map((mark) => mark.id), ["z"]);
    assert.deepEqual(replaced.state.notes, []);
    assert.equal(replaced.state.level, 3);
  });
});
