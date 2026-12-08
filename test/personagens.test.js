import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp, imageType } from "../server/http.js";
import { openDatabase } from "../server/db.js";
import { loadEnv } from "../server/env.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(path.join(root, ".env"));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

async function withApp(fn) {
  const db = await openDatabase(process.env.DATABASE_URL, { schema: "t_" + crypto.randomBytes(4).toString("hex"), max: 2 });
  const app = createApp({ db, root, devMagicLink: true, catalog: { version: "test", items: new Set() }, notify: async () => ({}) });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const jars = new Map();
  function client(name) {
    if (!jars.has(name)) jars.set(name, new Map());
    const jar = jars.get(name);
    return async (method, url, body, type) => {
      const headers = {};
      if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
      if (method !== "GET") {
        headers["content-type"] = type || "application/json";
        headers["x-csrf"] = jar.get("wk_csrf") || "";
      }
      const payload = method === "GET" || body == null ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body);
      const res = await fetch(base + url, { method, headers, body: payload, redirect: "manual" });
      for (const line of res.headers.getSetCookie()) {
        const pair = line.split(";")[0];
        const cut = pair.indexOf("=");
        jar.set(pair.slice(0, cut), decodeURIComponent(pair.slice(cut + 1)));
      }
      const raw = Buffer.from(await res.arrayBuffer());
      let data = raw;
      if ((res.headers.get("content-type") || "").includes("json")) data = JSON.parse(raw.toString("utf8"));
      return { status: res.status, data, type: res.headers.get("content-type") || "" };
    };
  }
  async function enter(name, email) {
    const call = client(name);
    await call("GET", "/api/health");
    const sent = await call("POST", "/api/auth/magic-link", { email });
    await call("GET", "/api/auth/verify?token=" + encodeURIComponent(new URL(sent.data.devLink).searchParams.get("token")));
    return call;
  }
  try {
    await fn({ client, enter });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
}

test("o tipo da foto vem dos bytes, não do nome", () => {
  assert.equal(imageType(PNG), "image/png");
  assert.equal(imageType(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)])), "image/jpeg");
  assert.equal(imageType(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(8)])), "image/webp");
  assert.equal(imageType(SVG), null);
});

test("vários personagens, o principal e o que acontece ao apagar", async () => {
  await withApp(async ({ enter }) => {
    const ada = await enter("ada", "ada@exemplo.com");
    const iop = (await ada("POST", "/api/characters", { name: "Ada Iop", className: "Iop", serverName: "Rubilax", level: 120 })).data.character;
    const cra = (await ada("POST", "/api/characters", { name: "Ada Cra", className: "Cra", level: 60 })).data.character;
    const bel = (await ada("POST", "/api/characters", { name: "Ada Bel", className: "Beléfone", level: 65 })).data.character;

    let me = await ada("GET", "/api/me");
    assert.equal(me.data.characters.length, 3);
    assert.equal(me.data.mainCharacterId, iop.id, "o primeiro personagem nasce principal");

    const chosen = await ada("POST", `/api/characters/${bel.id}/main`);
    assert.equal(chosen.status, 200);
    assert.equal(chosen.data.mainCharacterId, bel.id);

    // Apagar o principal passa a marca para o primeiro que sobrou.
    await ada("DELETE", `/api/characters/${bel.id}`);
    me = await ada("GET", "/api/me");
    assert.equal(me.data.mainCharacterId, iop.id);
    assert.deepEqual(me.data.characters.map((item) => item.id), [iop.id, cra.id]);

    // Ninguém marca como principal o personagem de outra conta.
    const bia = await enter("bia", "bia@exemplo.com");
    assert.equal((await bia("POST", `/api/characters/${cra.id}/main`)).status, 404);
  });
});

test("foto do personagem: só imagem, só o dono, e aberta no perfil público", async () => {
  await withApp(async ({ client, enter }) => {
    const ada = await enter("ada", "ada@exemplo.com");
    const iop = (await ada("POST", "/api/characters", { name: "Ada Iop" })).data.character;
    assert.equal(iop.photoUrl, null);

    const svg = await ada("PUT", `/api/characters/${iop.id}/photo`, SVG, "image/png");
    assert.equal(svg.status, 400);
    const big = await ada("PUT", `/api/characters/${iop.id}/photo`, Buffer.concat([PNG, Buffer.alloc(400 * 1024)]), "image/png");
    assert.equal(big.status, 413);

    const saved = await ada("PUT", `/api/characters/${iop.id}/photo`, PNG, "image/png");
    assert.equal(saved.status, 200);
    const url = saved.data.character.photoUrl;
    assert.match(url, new RegExp(`/api/characters/${iop.id}/photo\\?v=`));

    const own = await ada("GET", url);
    assert.equal(own.status, 200);
    assert.equal(own.type, "image/png");
    assert.ok(own.data.equals(PNG));

    const bia = await enter("bia", "bia@exemplo.com");
    assert.equal((await bia("GET", url)).status, 404);
    assert.equal((await bia("PUT", `/api/characters/${iop.id}/photo`, PNG, "image/png")).status, 404);
    const anon = client("anon");
    assert.equal((await anon("GET", url)).status, 404);

    await ada("PATCH", "/api/me", { publicProfile: true });
    assert.equal((await anon("GET", url)).status, 200);
    const me = await ada("GET", "/api/me");
    const profile = await anon("GET", "/u/" + me.data.user.id);
    assert.match(profile.data.toString("utf8"), /principal/);
    assert.match(profile.data.toString("utf8"), new RegExp(`/api/characters/${iop.id}/photo`));

    const cleared = await ada("DELETE", `/api/characters/${iop.id}/photo`);
    assert.equal(cleared.data.character.photoUrl, null);
    assert.equal((await ada("GET", url)).status, 404);
  });
});
