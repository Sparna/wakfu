import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/http.js";
import { openDatabase, setRole } from "../server/db.js";
import { loadEnv } from "../server/env.js";
import { canGrant } from "../server/roles.js";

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
  const notices = [];
  const app = createApp({
    db,
    root,
    devMagicLink: true,
    catalog: { version: "test", items: new Set(["2869"]) },
    notify: (message) => { notices.push(message); return { delivered: false }; }
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const jars = new Map();
  let active = "anon";
  jars.set(active, new Map());
  function use(name) {
    active = name;
    if (!jars.has(name)) jars.set(name, new Map());
  }
  async function call(method, url, body) {
    const jar = jars.get(active);
    const headers = {};
    if (jar.size) headers.cookie = [...jar].map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("; ");
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-csrf"] = jar.get("wk_csrf") || "";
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
    return { status: res.status, data };
  }
  async function enter(email) {
    await call("GET", "/api/health");
    const sent = await call("POST", "/api/auth/magic-link", { email });
    assert.equal(sent.status, 200);
    const token = new URL(sent.data.devLink).searchParams.get("token");
    const verified = await call("GET", "/api/auth/verify?token=" + encodeURIComponent(token));
    assert.equal(verified.status, 302);
    return call("GET", "/api/me");
  }
  /* Ninguém vira admin sozinho: o teste promove direto no banco. */
  async function admin(email) {
    const me = await enter(email);
    await setRole(db, me.data.user.id, "admin");
    return call("GET", "/api/me");
  }
  try {
    await fn({ call, use, enter, admin, notices });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
}

test("sênior não concede admin; admin concede", () => {
  assert.equal(canGrant("editor_senior", "admin"), false);
  assert.equal(canGrant("editor_senior", "editor_junior"), true);
  assert.equal(canGrant("admin", "editor_senior"), true);
  assert.equal(canGrant("usuario", "videomaker"), false);
});

test("cadastro entra como usuário e editor júnior entra na hora", async () => {
  await withApp(async ({ call, use, enter, notices }) => {
    use("ada");
    await enter("ada@exemplo.com");
    use("bia");
    await call("GET", "/api/health");
    const short = await call("POST", "/api/auth/register", {
      email: "bia@exemplo.com", password: "curta", displayName: "Bia"
    });
    assert.equal(short.status, 400);
    const created = await call("POST", "/api/auth/register", {
      email: "bia@exemplo.com", password: "senha-bia-1", displayName: "Bia"
    });
    assert.equal(created.status, 202);
    assert.equal((await call("GET", "/api/me")).status, 401);
    const token = new URL(created.data.devLink).searchParams.get("token");
    assert.equal((await call("GET", "/api/auth/verify?token=" + encodeURIComponent(token))).status, 302);
    const bia = await call("GET", "/api/me");
    assert.equal(bia.data.user.role, "usuario");
    assert.equal(bia.data.user.displayName, "Bia");
    assert.equal(bia.data.user.hasPassword, true);
    const again = await call("POST", "/api/auth/register", {
      email: "bia@exemplo.com", password: "senha-bia-1", displayName: "Bia"
    });
    assert.equal(again.status, 202);
    const junior = await call("POST", "/api/me/editor-junior");
    assert.equal(junior.status, 200);
    assert.equal(junior.data.user.role, "editor_junior");
    assert.match(notices.at(-1).subject, /júnior/i);
    assert.match(notices.at(-1).text, /bia@exemplo.com/);
    const repeat = await call("POST", "/api/me/editor-junior");
    assert.equal(repeat.status, 400);
  });
});

test("edição de júnior só aparece depois da aprovação", async () => {
  await withApp(async ({ call, use, enter, admin, notices }) => {
    use("ada");
    const ada = await admin("ada@exemplo.com");
    assert.equal(ada.data.user.role, "admin");

    use("bia");
    await enter("bia@exemplo.com");
    const junior = await call("POST", "/api/me/editor-junior");
    assert.equal(junior.status, 200);
    assert.equal(junior.data.user.role, "editor_junior");
    assert.match(notices.at(-1).text, /bia@exemplo.com/);

    const edit = await call("POST", "/api/edits", {
      kind: "class_text",
      targetId: "iop",
      title: "Iop no grupo",
      body: { summary: "Fecha o alvo que o grupo marcou.", position: "", combo: "" }
    });
    assert.equal(edit.status, 201);
    assert.equal(edit.data.status, "pending");
    assert.match(notices.at(-1).subject, /aprovar/i);
    assert.match(notices.at(-1).text, /bia@exemplo.com/);

    const hidden = await call("GET", "/api/classes/iop");
    assert.equal(hidden.data.summary.includes("Fecha o alvo"), false);

    use("ada");
    const approved = await call("POST", `/api/edits/${edit.data.id}/review`, { decision: "approve" });
    assert.equal(approved.status, 200);
    const shown = await call("GET", "/api/classes/iop");
    assert.match(shown.data.summary, /Fecha o alvo/);
  });
});

test("imagens e vídeos da edição saem na ordem enviada", async () => {
  await withApp(async ({ call, use, enter, admin }) => {
    use("ada");
    await admin("ada@exemplo.com");
    const edit = await call("POST", "/api/edits", {
      kind: "class_text",
      targetId: "cra",
      title: "Cra com mídia",
      body: {
        summary: "Segura a linha.",
        media: [
          { type: "image", url: "https://exemplo.com/linha.png", title: "Linha" },
          { type: "video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Primeiro vídeo" },
          { type: "image", url: "https://exemplo.com/canto.png", title: "Canto" },
          { type: "video", url: "https://youtu.be/dQw4w9WgXcQ", title: "Segundo vídeo" }
        ]
      }
    });
    assert.equal(edit.status, 201);
    assert.deepEqual(edit.data.body.media.map((item) => item.title), ["Linha", "Primeiro vídeo", "Canto", "Segundo vídeo"]);
    const shown = await call("GET", "/api/classes/cra");
    assert.deepEqual(shown.data.media.map((item) => item.type), ["image", "video", "image", "video"]);
    const broken = await call("POST", "/api/edits", {
      kind: "class_text",
      targetId: "cra",
      title: "Link ruim",
      body: { summary: "", media: [{ type: "video", url: "https://exemplo.com/nao-e-video", title: "Fora" }] }
    });
    assert.equal(broken.status, 400);
  });
});

test("sênior não aprova pedido de admin e admin aprova", async () => {
  await withApp(async ({ call, use, enter, admin }) => {
    use("ada");
    await admin("ada@exemplo.com");
    use("bia");
    await enter("bia@exemplo.com");
    const seniorAsk = await call("POST", "/api/role-requests", {
      role: "editor_senior",
      message: "Já revisei texto de classe e de dungeon neste guia."
    });
    use("ada");
    await call("POST", `/api/role-requests/${seniorAsk.data.id}/review`, { decision: "approve" });

    use("caio");
    await enter("caio@exemplo.com");
    const adminAsk = await call("POST", "/api/role-requests", {
      role: "admin",
      message: "Preciso conceder o perfil de editor sênior para o grupo."
    });
    use("bia");
    const blocked = await call("POST", `/api/role-requests/${adminAsk.data.id}/review`, { decision: "approve" });
    assert.equal(blocked.status, 403);
    use("ada");
    const allowed = await call("POST", `/api/role-requests/${adminAsk.data.id}/review`, { decision: "approve" });
    assert.equal(allowed.status, 200);
  });
});

test("vídeo do VideoMaker fica oculto até a aprovação", async () => {
  await withApp(async ({ call, use, enter, admin }) => {
    use("ada");
    await admin("ada@exemplo.com");
    use("bia");
    await enter("bia@exemplo.com");
    const asked = await call("POST", "/api/role-requests", {
      role: "videomaker",
      message: "Tenho um vídeo curto do combo do Iop neste patch."
    });
    use("ada");
    await call("POST", `/api/role-requests/${asked.data.id}/review`, { decision: "approve" });
    use("bia");
    const edit = await call("POST", "/api/edits", {
      kind: "video",
      targetId: "iop",
      title: "Combo do Iop",
      body: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Combo do Iop", note: "Exemplo." }
    });
    assert.equal(edit.data.status, "pending");
    const before = await call("GET", "/api/classes/iop");
    assert.equal(before.data.videos.length, 0);
    use("ada");
    await call("POST", `/api/edits/${edit.data.id}/review`, { decision: "approve" });
    const after = await call("GET", "/api/classes/iop");
    assert.equal(after.data.videos.length, 1);
  });
});

test("usuário não envia edição", async () => {
  await withApp(async ({ call, use, enter }) => {
    use("ada");
    await enter("ada@exemplo.com");
    use("bia");
    const bia = await enter("bia@exemplo.com");
    assert.equal(bia.data.user.role, "usuario");
    const edit = await call("POST", "/api/edits", {
      kind: "dungeon_text",
      targetId: "torre-astrub",
      title: "Torre",
      body: { approach: "", boss: "Nome visto no jogo", bossNote: "Padrão ainda curto." }
    });
    assert.equal(edit.status, 403);
  });
});
