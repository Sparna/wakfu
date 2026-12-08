import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/http.js";
import { openDatabase, setRole } from "../server/db.js";
import { devMagicLinkAllowed, loadEnv } from "../server/env.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(path.join(root, ".env"));

/* Abre o app num schema próprio, com um cliente (cookies separados) por nome. */
async function withApp(fn, { devMagicLink = true, adminEmails = "" } = {}) {
  const saved = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = adminEmails;
  const db = await openDatabase(process.env.DATABASE_URL, { schema: "t_" + crypto.randomBytes(4).toString("hex"), max: 2 });
  const app = createApp({ db, root, devMagicLink, catalog: { version: "test", items: new Set() }, notify: async () => ({ delivered: false }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const jars = new Map();
  function client(name) {
    if (!jars.has(name)) jars.set(name, new Map());
    const jar = jars.get(name);
    return async (method, url, body) => {
      const headers = {};
      if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
      if (method !== "GET") {
        headers["content-type"] = "application/json";
        headers["x-csrf"] = jar.get("wk_csrf") || "";
      }
      const res = await fetch(base + url, { method, headers, body: method === "GET" || body == null ? undefined : JSON.stringify(body), redirect: "manual" });
      for (const line of res.headers.getSetCookie()) {
        const pair = line.split(";")[0];
        const cut = pair.indexOf("=");
        jar.set(pair.slice(0, cut), decodeURIComponent(pair.slice(cut + 1)));
      }
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, data };
    };
  }
  const open = (call, link) => call("GET", "/api/auth/verify?token=" + encodeURIComponent(new URL(link).searchParams.get("token")));
  try {
    await fn({ client, open, db });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    if (saved === undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = saved;
  }
}

test("cadastro com o e-mail do admin só vale depois de abrir o link do e-mail", async () => {
  await withApp(async ({ client, open }) => {
    const intruso = client("intruso");
    await intruso("GET", "/api/health");
    const sent = await intruso("POST", "/api/auth/register", { email: "dono@exemplo.com", password: "senha-do-intruso", displayName: "Intruso" });
    assert.equal(sent.status, 202);
    assert.equal((await intruso("GET", "/api/me")).status, 401);

    // O dono abre o link que chegou no e-mail dele: a conta nasce admin, com a senha do cadastro.
    const dono = client("dono");
    assert.equal((await open(dono, sent.data.devLink)).status, 302);
    const me = await dono("GET", "/api/me");
    assert.equal(me.data.user.role, "admin");

    // O mesmo link não vale duas vezes.
    assert.equal((await open(client("outro"), sent.data.devLink)).status, 400);
  }, { adminEmails: "dono@exemplo.com" });
});

test("cadastro de e-mail que já tem conta manda link de entrada e não troca a senha", async () => {
  await withApp(async ({ client, open }) => {
    const ada = client("ada");
    await ada("GET", "/api/health");
    const first = await ada("POST", "/api/auth/register", { email: "ada@exemplo.com", password: "senha-da-ada", displayName: "Ada" });
    await open(ada, first.data.devLink);
    await ada("POST", "/api/auth/logout");

    const intruso = client("intruso");
    await intruso("GET", "/api/health");
    const second = await intruso("POST", "/api/auth/register", { email: "ada@exemplo.com", password: "senha-do-intruso", displayName: "X" });
    assert.equal(second.status, 202);
    assert.equal(second.data.message, first.data.message);

    const login = client("login");
    await login("GET", "/api/health");
    assert.equal((await login("POST", "/api/auth/login", { email: "ada@exemplo.com", password: "senha-do-intruso" })).status, 401);
    assert.equal((await login("POST", "/api/auth/login", { email: "ada@exemplo.com", password: "senha-da-ada" })).status, 200);
  });
});

test("ninguém vira admin por ser o primeiro ou por faltar admin", async () => {
  await withApp(async ({ client, open, db }) => {
    const ada = client("ada");
    await ada("GET", "/api/health");
    const sent = await ada("POST", "/api/auth/magic-link", { email: "ada@exemplo.com" });
    await open(ada, sent.data.devLink);
    const me = await ada("GET", "/api/me");
    assert.equal(me.data.user.role, "usuario");

    // O único admin não apaga a própria conta.
    await setRole(db, me.data.user.id, "admin");
    const blocked = await ada("DELETE", "/api/me", { confirm: "APAGAR" });
    assert.equal(blocked.status, 400);

    // Com outro admin, apaga; e quem chega depois continua usuário.
    const bia = client("bia");
    await bia("GET", "/api/health");
    const biaLink = await bia("POST", "/api/auth/magic-link", { email: "bia@exemplo.com" });
    await open(bia, biaLink.data.devLink);
    await setRole(db, (await bia("GET", "/api/me")).data.user.id, "admin");
    assert.equal((await ada("DELETE", "/api/me", { confirm: "APAGAR" })).status, 200);
    await bia("DELETE", "/api/me", { confirm: "APAGAR" });

    const caio = client("caio");
    await caio("GET", "/api/health");
    const caioLink = await caio("POST", "/api/auth/register", { email: "caio@exemplo.com", password: "senha-do-caio", displayName: "Caio" });
    await open(caio, caioLink.data.devLink);
    assert.equal((await caio("GET", "/api/me")).data.user.role, "usuario");
  });
});

test("o link de entrada não aparece na resposta sem DEV_MAGIC_LINK", async () => {
  assert.equal(devMagicLinkAllowed({}), false);
  assert.equal(devMagicLinkAllowed({ NODE_ENV: "development" }), false);
  assert.equal(devMagicLinkAllowed({ DEV_MAGIC_LINK: "1" }), true);
  assert.equal(devMagicLinkAllowed({ DEV_MAGIC_LINK: "1", NODE_ENV: "production" }), false);
  await withApp(async ({ client }) => {
    const ana = client("ana");
    await ana("GET", "/api/health");
    const link = await ana("POST", "/api/auth/magic-link", { email: "ana@exemplo.com" });
    assert.equal(link.status, 200);
    assert.equal(link.data.devLink, undefined);
    const signup = await ana("POST", "/api/auth/register", { email: "ana2@exemplo.com", password: "senha-da-ana", displayName: "Ana" });
    assert.equal(signup.data.devLink, undefined);
  }, { devMagicLink: false });
});
