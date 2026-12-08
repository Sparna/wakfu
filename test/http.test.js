import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/http.js";
import { ensureAdmin, openDatabase } from "../server/db.js";
import { loadEnv } from "../server/env.js";
import { hashPassword } from "../server/password.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(path.join(root, ".env"));

function jarFrom(res, jar) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const pair = line.split(";")[0];
    const cut = pair.indexOf("=");
    jar.set(pair.slice(0, cut), decodeURIComponent(pair.slice(cut + 1)));
  }
}

async function withApp(fn) {
  const db = await openDatabase(process.env.DATABASE_URL, { schema: "t_" + crypto.randomBytes(4).toString("hex"), max: 2 });
  const app = createApp({
    db,
    root,
    devMagicLink: true,
    catalog: { version: "test", items: new Set(["2869"]) }
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = new Map();
  async function call(method, url, body, opts) {
    const headers = {};
    if (jar.size) headers.cookie = [...jar].map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("; ");
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      if (!opts || opts.csrf !== false) headers["x-csrf"] = jar.get("wk_csrf") || "";
    }
    const res = await fetch(base + url, {
      method,
      headers,
      body: method === "GET" || body == null ? undefined : JSON.stringify(body),
      redirect: "manual"
    });
    jarFrom(res, jar);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  try {
    await fn(call, db);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
}

test("conta, progresso, conflito e set", async () => {
  await withApp(async (call) => {
    const anon = await call("GET", "/api/me");
    assert.equal(anon.status, 401);
    assert.ok(anon.data);

    const blocked = await call("POST", "/api/auth/magic-link", { email: "ada@exemplo.com" }, { csrf: false });
    assert.equal(blocked.status, 403);

    const sent = await call("POST", "/api/auth/magic-link", { email: "ada@exemplo.com" });
    assert.equal(sent.status, 200);
    assert.match(sent.data.devLink, /token=/);

    const token = new URL(sent.data.devLink).searchParams.get("token");
    const verified = await call("GET", "/api/auth/verify?token=" + encodeURIComponent(token));
    assert.equal(verified.status, 302);
    assert.equal(verified.headers.get("location"), "/?entrou=1");

    const me = await call("GET", "/api/me");
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, "ada@exemplo.com");

    const created = await call("POST", "/api/characters", { name: "Ada", className: "Iop", serverName: "Rubilax", level: 21 });
    assert.equal(created.status, 201);
    const id = created.data.character.id;

    const marked = await call("PUT", `/api/characters/${id}/state`, {
      mode: "patch",
      level: 21,
      marks: [{ id: "rii", done: true, at: "2024-06-01T00:00:00.000Z" }]
    });
    assert.equal(marked.status, 200);
    assert.equal(marked.data.marks.find((mark) => mark.id === "rii").done, true);

    const older = await call("PUT", `/api/characters/${id}/state`, {
      mode: "patch",
      marks: [{ id: "rii", done: false, at: "2024-01-01T00:00:00.000Z" }]
    });
    assert.equal(older.data.marks.find((mark) => mark.id === "rii").done, true);

    const newer = await call("PUT", `/api/characters/${id}/state`, {
      mode: "patch",
      marks: [{ id: "rii", done: false, at: "2024-12-01T00:00:00.000Z" }]
    });
    assert.equal(newer.data.marks.find((mark) => mark.id === "rii").done, false);

    const joined = await call("PUT", `/api/characters/${id}/state`, {
      mode: "union",
      level: 40,
      marks: [{ id: "astrub", done: true, at: "2024-12-02T00:00:00.000Z" }]
    });
    assert.equal(joined.data.level, 40);
    assert.equal(joined.data.marks.find((mark) => mark.id === "astrub").done, true);
    assert.equal(joined.data.marks.find((mark) => mark.id === "rii").done, false);

    const clash = await call("PUT", `/api/characters/${id}/state`, {
      mode: "replace",
      baseRevision: 0,
      level: 1,
      marks: []
    });
    assert.equal(clash.status, 409);

    const replaced = await call("PUT", `/api/characters/${id}/state`, {
      mode: "replace",
      baseRevision: clash.data.revision,
      level: 10,
      marks: [{ id: "amakna", done: true, at: "2025-01-01T00:00:00.000Z" }],
      notes: [{ id: "amakna", body: "levar os emotes", at: "2025-01-01T00:00:00.000Z" }]
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.data.level, 10);
    assert.equal(replaced.data.notes[0].body, "levar os emotes");
    assert.equal(replaced.data.marks.some((mark) => mark.id === "astrub"), false);

    const set = await call("POST", "/api/sets", {
      title: "Iop de estrada",
      visibility: "link",
      characterId: id,
      body: { note: "sem escudo", slots: [{ slot: "arma", itemId: "2869" }, { slot: "anel", itemId: "nao-existe" }] }
    });
    assert.equal(set.status, 201);
    assert.equal(set.data.set.body.slots.length, 1);

    const snap = await call("POST", `/api/sets/${set.data.set.id}/snapshots`);
    assert.equal(snap.status, 201);
    const shared = await call("GET", snap.data.snapshot.url);
    assert.equal(shared.status, 200);
    assert.match(shared.data, /Iop de estrada/);
    assert.match(shared.data, /2869/);

    const hidden = await call("GET", "/u/" + me.data.user.id);
    assert.equal(hidden.status, 404);
    const opened = await call("PATCH", "/api/me", { publicProfile: true });
    assert.equal(opened.status, 200);
    const profile = await call("GET", "/u/" + me.data.user.id);
    assert.equal(profile.status, 200);
    assert.match(profile.data, /Ada/);
    assert.doesNotMatch(profile.data, /amakna/);

    const dumped = await call("GET", "/api/me/export");
    assert.equal(dumped.data.characters[0].name, "Ada");

    const removed = await call("DELETE", "/api/me", { confirm: "APAGAR" });
    assert.equal(removed.status, 200);
    const gone = await call("GET", "/api/me");
    assert.equal(gone.status, 401);
  });
});

test("um jogador não lê o personagem de outro", async () => {
  await withApp(async (call) => {
    await call("GET", "/api/me");
    const first = await call("POST", "/api/auth/magic-link", { email: "um@exemplo.com" });
    await call("GET", "/api/auth/verify?token=" + encodeURIComponent(new URL(first.data.devLink).searchParams.get("token")));
    const created = await call("POST", "/api/characters", { name: "Um", level: 5 });
    await call("POST", "/api/auth/logout");

    await call("GET", "/api/me");
    const second = await call("POST", "/api/auth/magic-link", { email: "dois@exemplo.com" });
    await call("GET", "/api/auth/verify?token=" + encodeURIComponent(new URL(second.data.devLink).searchParams.get("token")));
    const peeked = await call("GET", "/api/characters/" + created.data.character.id + "/state");
    assert.equal(peeked.status, 404);
  });
});

test("entra com e-mail e senha e essa conta é admin", async () => {
  await withApp(async (call, db) => {
    await ensureAdmin(db, {
      email: "dono@exemplo.com",
      passwordHash: hashPassword("segredo-teste"),
      displayName: "Dono"
    });
    await call("GET", "/api/health");
    const wrong = await call("POST", "/api/auth/login", { email: "dono@exemplo.com", password: "outra" });
    assert.equal(wrong.status, 401);
    const ok = await call("POST", "/api/auth/login", { email: "dono@exemplo.com", password: "segredo-teste" });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.user.role, "admin");
    assert.equal(ok.data.user.email, "dono@exemplo.com");
    assert.equal(ok.data.user.hasPassword, true);

    const denied = await call("POST", "/api/me/password", { current: "outra", password: "senha-nova-1" });
    assert.equal(denied.status, 400);

    const changed = await call("POST", "/api/me/password", { current: "segredo-teste", password: "senha-nova-1" });
    assert.equal(changed.status, 200);
    await call("POST", "/api/auth/logout");
    const old = await call("POST", "/api/auth/login", { email: "dono@exemplo.com", password: "segredo-teste" });
    assert.equal(old.status, 401);
    const again = await call("POST", "/api/auth/login", { email: "dono@exemplo.com", password: "senha-nova-1" });
    assert.equal(again.status, 200);
  });
});
