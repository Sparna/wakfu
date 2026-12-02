import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import * as dbx from "./db.js";
import { notifyAdmin, sendConfirmLink, sendMagicLink } from "./mail.js";
import { checkPassword, hashPassword } from "./password.js";
import { roleLabel } from "./roles.js";
import { registerDesk } from "./desk.js";

const DAY = 24 * 60 * 60;
const ID_OK = /^[a-zA-Z0-9_-]{1,80}$/;
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VISIBILITY = new Set(["private", "link", "public"]);

function token() {
  return crypto.randomBytes(32).toString("base64url");
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const piece = part.trim();
    const cut = piece.indexOf("=");
    if (cut < 0) continue;
    if (piece.slice(0, cut) === name) return decodeURIComponent(piece.slice(cut + 1));
  }
  return "";
}

function cookie(name, value, { maxAge, httpOnly, secure }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
  if (maxAge != null) parts.push(`Max-Age=${maxAge}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function isSecure(req) {
  return req.secure || req.get("x-forwarded-proto") === "https";
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
}

function cleanMarks(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const mark of list.slice(0, 800)) {
    const id = String(mark?.id || "");
    if (!ID_OK.test(id)) continue;
    out.push({ id, done: !!mark.done, at: typeof mark.at === "string" ? mark.at.slice(0, 40) : "" });
  }
  return out;
}

function cleanNotes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const note of list.slice(0, 400)) {
    const id = String(note?.id || "");
    if (!ID_OK.test(id)) continue;
    out.push({
      id,
      body: String(note.body || "").slice(0, 500),
      at: typeof note.at === "string" ? note.at.slice(0, 40) : ""
    });
  }
  return out;
}

function cleanSetBody(body, items) {
  const note = String(body?.note || "").slice(0, 500);
  const slots = [];
  if (Array.isArray(body?.slots)) {
    for (const slot of body.slots.slice(0, 24)) {
      const name = String(slot?.slot || "");
      if (!/^[a-z0-9_-]{1,40}$/i.test(name)) continue;
      const itemId = slot?.itemId == null || slot.itemId === "" ? null : String(slot.itemId);
      if (itemId && !items.has(itemId)) continue;
      slots.push({ slot: name, itemId });
    }
  }
  return { note, slots };
}

import { imageType } from "./images.js";

export { imageType };

const PHOTO_MAX = 300 * 1024;

function page(title, body) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<body style="font-family:Segoe UI,sans-serif;background:#f3eedb;color:#103636;max-width:680px;margin:40px auto;padding:0 16px;line-height:1.5">
<p><a href="/">Jornada no Wakfu</a></p>
<h1>${esc(title)}</h1>
${body}
</body></html>`;
}

function loadCatalog(root) {
  const file = path.join(root, "data", "catalog.json");
  if (!fs.existsSync(file)) return { version: "0", items: new Set(), ids: [] };
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  return { version: json.version || "0", items: new Set(Object.keys(json.items || {})), ids: json.ids || [], raw: json };
}

/* Contador por chave numa janela de tempo. As chaves vencidas saem a cada janela, para o mapa não crescer sem fim. */
export function hits(windowMs, max) {
  const bucket = new Map();
  let sweepAt = Date.now() + windowMs;
  return (key) => {
    const now = Date.now();
    if (now > sweepAt) {
      for (const [name, row] of bucket) if (now > row.reset) bucket.delete(name);
      sweepAt = now + windowMs;
    }
    const row = bucket.get(key) || { n: 0, reset: now + windowMs };
    if (now > row.reset) { row.n = 0; row.reset = now + windowMs; }
    row.n += 1;
    bucket.set(key, row);
    return row.n <= max;
  };
}

/* Limites padrão. Os testes passam números menores em createApp({ limits }). */
export const LIMITS = { perEmail: 8, perIp: 30, editsPerHour: 20, uploadsPerHour: 60 };

export function createApp({ db, root, devMagicLink = false, catalog, notify = notifyAdmin, limits = {} } = {}) {
  const lim = { ...LIMITS, ...limits };
  const app = express();
  for (const method of ["get", "post", "put", "patch", "delete"]) {
    const original = app[method].bind(app);
    app[method] = (routePath, ...handlers) => original(routePath, ...handlers.map((handler) => (
      typeof handler === "function"
        ? (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
        : handler
    )));
  }
  const known = catalog || loadCatalog(root);
  const allowMagic = hits(15 * 60 * 1000, lim.perEmail);
  const allowIp = hits(15 * 60 * 1000, lim.perIp);
  /* Entrar, pedir link e cadastrar contam juntos por IP, além do limite por e-mail. */
  function ipBlocked(req, res) {
    if (allowIp(req.ip || "local")) return false;
    res.status(429).json({ message: "Muitas tentativas deste endereço. Espere um pouco." });
    return true;
  }
  app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "same-origin");
    res.set("X-Frame-Options", "SAMEORIGIN");
    next();
  });
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "64kb" }));

  function secure(req) { return isSecure(req); }

  function ensureCsrf(req, res) {
    let value = readCookie(req, "wk_csrf");
    if (!value) {
      value = token();
      res.append("Set-Cookie", cookie("wk_csrf", value, { maxAge: 30 * DAY, httpOnly: false, secure: secure(req) }));
    }
    return value;
  }

  function csrfOk(req, res) {
    const expected = ensureCsrf(req, res);
    const origin = req.get("origin");
    if (origin) {
      const host = `${req.protocol}://${req.get("host")}`;
      if (origin !== host) {
        res.status(403).json({ message: "Origem recusada." });
        return false;
      }
    }
    const sent = req.get("x-csrf") || "";
    if (!sent || sent !== expected) {
      res.status(403).json({ message: "Recarregue a página e tente de novo." });
      return false;
    }
    return true;
  }

  async function currentUser(req) {
    const raw = readCookie(req, "wk_session");
    if (!raw) return null;
    return dbx.userBySession(db, hash(raw));
  }

  async function requireUser(req, res) {
    const user = await currentUser(req);
    if (!user) {
      res.status(401).json({ message: "Entre para continuar." });
      return null;
    }
    return user;
  }

  async function ownCharacter(user, id, res) {
    const character = await dbx.getCharacter(db, id);
    if (!character || character.user_id !== user.id) {
      res.status(404).json({ message: "Personagem não encontrado." });
      return null;
    }
    return character;
  }

  function startSession(res, req, rawSession) {
    res.append("Set-Cookie", cookie("wk_session", rawSession, { maxAge: 30 * DAY, httpOnly: true, secure: secure(req) }));
    ensureCsrf(req, res);
  }

  async function mePayload(user) {
    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.display_name,
        publicProfile: !!user.public_profile,
        role: user.role || "usuario",
        roleLabel: roleLabel(user.role),
        hasPassword: !!user.password_hash
      },
      activeCharacterId: user.active_character_id,
      mainCharacterId: user.main_character_id,
      characters: (await dbx.listCharacters(db, user.id)).map(dbx.publicCharacter)
    };
  }

  app.get("/api/health", (req, res) => {
    ensureCsrf(req, res);
    res.json({ ok: true });
  });

  app.get("/api/catalog", (req, res) => {
    if (known.raw) return res.json(known.raw);
    const file = path.join(root, "data", "catalog.json");
    if (!fs.existsSync(file)) return res.status(404).json({ message: "Catálogo ainda não foi gerado." });
    res.type("json").send(fs.readFileSync(file));
  });

  app.get("/api/me", async (req, res) => {
    ensureCsrf(req, res);
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ message: "Sem sessão." });
    res.json(await mePayload(user));
  });

  app.post("/api/auth/magic-link", async (req, res, next) => {
    try {
      if (!csrfOk(req, res)) return;
      const email = String(req.body?.email || "").trim().toLowerCase();
      if (!EMAIL_OK.test(email) || email.length > 200) {
        return res.status(400).json({ message: "Digite um e-mail válido." });
      }
      const ip = req.ip || "local";
      if (ipBlocked(req, res)) return;
      if (!allowMagic(`${ip}|${email}`)) {
        return res.status(429).json({ message: "Muitas tentativas. Espere um pouco." });
      }
      const raw = token();
      const expires = new Date(Date.now() + 20 * 60 * 1000).toISOString();
      await dbx.createMagicLink(db, email, hash(raw), expires);
      const url = `${req.protocol}://${req.get("host")}/api/auth/verify?token=${encodeURIComponent(raw)}`;
      await sendMagicLink({ to: email, url });
      const body = { ok: true, message: "Se o e-mail estiver certo, o link chega em seguida. Ele vale 20 minutos." };
      if (devMagicLink) body.devLink = url;
      res.json(body);
    } catch (error) { next(error); }
  });

  app.get("/api/auth/verify", async (req, res) => {
    const raw = String(req.query.token || "");
    const link = raw ? await dbx.takeMagicLink(db, hash(raw)) : null;
    if (!link) return res.status(400).type("html").send(page("Link vencido", "<p>Peça outro link na página do guia.</p>"));
    const email = link.email;
    let user = await dbx.findUserByEmail(db, email);
    if (!user) {
      const local = email.split("@")[0].replace(/[^\p{L}\p{N} ]/gu, "").trim().slice(0, 40);
      user = await dbx.createUser(db, {
        id: crypto.randomUUID(),
        email,
        displayName: link.display_name || local || "Jogador",
        passwordHash: link.purpose === "register" ? link.password_hash : null
      });
    } else if (link.purpose === "register" && link.password_hash && !user.password_hash) {
      user = await dbx.setPassword(db, user.id, link.password_hash);
    }
    const rawSession = token();
    await dbx.createSession(db, user.id, hash(rawSession), new Date(Date.now() + 30 * DAY * 1000).toISOString());
    startSession(res, req, rawSession);
    res.redirect(302, "/?entrou=1");
  });

  app.post("/api/auth/login", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!EMAIL_OK.test(email) || !password) return res.status(400).json({ message: "Digite o e-mail e a senha." });
    const ip = req.ip || "local";
    if (ipBlocked(req, res)) return;
    if (!allowMagic(`${ip}|senha|${email}`)) return res.status(429).json({ message: "Muitas tentativas. Espere um pouco." });
    const user = await dbx.findUserByEmail(db, email);
    if (!user || !checkPassword(password, user.password_hash)) {
      return res.status(401).json({ message: "E-mail ou senha não conferem." });
    }
    const rawSession = token();
    await dbx.createSession(db, user.id, hash(rawSession), new Date(Date.now() + 30 * DAY * 1000).toISOString());
    startSession(res, req, rawSession);
    res.json(await mePayload(user));
  });

  /* O cadastro só vira conta quando a pessoa abre o link enviado ao e-mail. A resposta é a mesma
     para e-mail novo e para e-mail que já tem conta, para não revelar quem está cadastrado. */
  app.post("/api/auth/register", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!EMAIL_OK.test(email) || email.length > 200) return res.status(400).json({ message: "Digite um e-mail válido." });
    if (password.length < 8 || password.length > 200) {
      return res.status(400).json({ message: "A senha precisa ter de 8 a 200 caracteres." });
    }
    const ip = req.ip || "local";
    if (ipBlocked(req, res)) return;
    if (!allowMagic(`${ip}|cadastro|${email}`)) return res.status(429).json({ message: "Muitas tentativas. Espere um pouco." });
    const typed = String(req.body?.displayName || "").replace(/[^\p{L}\p{N} .-]/gu, "").trim().slice(0, 40);
    const raw = token();
    const expires = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    const url = `${req.protocol}://${req.get("host")}/api/auth/verify?token=${encodeURIComponent(raw)}`;
    if (await dbx.findUserByEmail(db, email)) {
      await dbx.createMagicLink(db, email, hash(raw), expires, { purpose: "login" });
      await sendMagicLink({ to: email, url });
    } else {
      await dbx.createMagicLink(db, email, hash(raw), expires, {
        purpose: "register",
        passwordHash: hashPassword(password),
        displayName: typed
      });
      await sendConfirmLink({ to: email, url });
    }
    const body = { ok: true, message: "Enviamos um link para o seu e-mail. Abra o link em até 20 minutos para ativar a conta." };
    if (devMagicLink) body.devLink = url;
    res.status(202).json(body);
  });

  app.get("/cadastro", async (req, res) => {
    ensureCsrf(req, res);
    res.set("Cache-Control", "no-store");
    const user = await currentUser(req);
    if (user) {
      return res.type("html").send(page("Criar conta", `<p>Você já está em ${esc(user.display_name)}.</p><p><a href="/">Voltar à jornada</a></p>`));
    }
    res.type("html").send(page("Criar conta", `
      <p>A conta entra como usuário. O guia continua disponível e o progresso passa a ficar na conta. Editor júnior se pede depois, em Meu personagem.</p>
      <p>Depois de enviar, abra o link que chega no seu e-mail para ativar a conta.</p>
      <form id="cadastro" style="display:flex;flex-direction:column;gap:10px;max-width:360px">
        <label>Nome<br><input id="nome" required maxlength="40" autocomplete="nickname" style="width:100%;padding:8px;margin-top:4px"></label>
        <label>E-mail<br><input id="email" type="email" required maxlength="200" autocomplete="username" style="width:100%;padding:8px;margin-top:4px"></label>
        <label>Senha<br><input id="senha" type="password" required minlength="8" maxlength="200" autocomplete="new-password" style="width:100%;padding:8px;margin-top:4px"></label>
        <label>Repita a senha<br><input id="senha2" type="password" required minlength="8" maxlength="200" autocomplete="new-password" style="width:100%;padding:8px;margin-top:4px"></label>
        <button type="submit">Criar conta</button>
        <p id="msg"></p>
      </form>
      <p><a href="/">Já tenho conta</a></p>
      <script>
        function csrf() {
          const match = document.cookie.match(/(?:^|; )wk_csrf=([^;]*)/);
          return match ? decodeURIComponent(match[1]) : "";
        }
        document.getElementById("cadastro").addEventListener("submit", async (event) => {
          event.preventDefault();
          const msg = document.getElementById("msg");
          const password = document.getElementById("senha").value;
          if (password !== document.getElementById("senha2").value) {
            msg.textContent = "A senha e a repetição não são iguais.";
            return;
          }
          msg.textContent = "Enviando…";
          const res = await fetch("/api/auth/register", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json", "x-csrf": csrf() },
            body: JSON.stringify({
              displayName: document.getElementById("nome").value,
              email: document.getElementById("email").value,
              password
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { msg.textContent = data.message || "Não consegui criar a conta."; return; }
          msg.textContent = data.message;
          if (data.devLink) {
            const link = document.createElement("a");
            link.href = data.devLink;
            link.textContent = "Abrir o link deste computador";
            msg.append(" ", link);
          }
        });
      </script>`));
  });

  app.post("/api/auth/logout", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const raw = readCookie(req, "wk_session");
    if (raw) await dbx.deleteSession(db, hash(raw));
    res.append("Set-Cookie", cookie("wk_session", "", { maxAge: 0, httpOnly: true, secure: secure(req) }));
    res.json({ ok: true });
  });

  app.patch("/api/me", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const name = req.body?.displayName != null ? String(req.body.displayName).trim() : null;
    if (name != null && !name) return res.status(400).json({ message: "O nome não pode ficar vazio." });
    const updated = await dbx.updateUser(db, user.id, {
      displayName: name,
      publicProfile: req.body?.publicProfile
    });
    res.json(await mePayload(updated));
  });

  app.post("/api/me/password", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const current = String(req.body?.current || "");
    const next = String(req.body?.password || "");
    if (next.length < 8 || next.length > 200) {
      return res.status(400).json({ message: "A senha nova precisa ter de 8 a 200 caracteres." });
    }
    if (user.password_hash) {
      if (!checkPassword(current, user.password_hash)) {
        return res.status(400).json({ message: "A senha atual não confere." });
      }
      if (checkPassword(next, user.password_hash)) {
        return res.status(400).json({ message: "Escolha uma senha diferente da atual." });
      }
    }
    const updated = await dbx.setPassword(db, user.id, hashPassword(next));
    res.json(await mePayload(updated));
  });

  app.post("/api/me/editor-junior", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (user.role !== "usuario") {
      return res.status(400).json({ message: "Esse pedido vale para quem ainda é usuário." });
    }
    const updated = await dbx.setRole(db, user.id, "editor_junior");
    await notify({
      subject: `Novo editor júnior: ${updated.display_name}`,
      text: `${updated.display_name} (${updated.email}) pediu editor júnior e já entrou com esse perfil.\nAs edições dessa pessoa ficam paradas até você aprovar.\n\n${req.protocol}://${req.get("host")}/oficina\n`
    });
    res.json(await mePayload(updated));
  });

  app.delete("/api/me", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (req.body?.confirm !== "APAGAR") return res.status(400).json({ message: "Escreva APAGAR para confirmar." });
    if (user.role === "admin" && await dbx.countAdmins(db) <= 1) {
      return res.status(400).json({ message: "Você é o único admin. Passe o perfil de admin para outra pessoa antes de apagar a conta." });
    }
    await dbx.deleteUser(db, user.id);
    res.append("Set-Cookie", cookie("wk_session", "", { maxAge: 0, httpOnly: true, secure: secure(req) }));
    res.json({ ok: true });
  });

  app.get("/api/me/export", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    res.json(await dbx.exportUser(db, user.id));
  });

  app.get("/api/characters", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    res.json({ characters: (await dbx.listCharacters(db, user.id)).map(dbx.publicCharacter), activeCharacterId: user.active_character_id });
  });

  app.post("/api/characters", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (await dbx.countCharacters(db, user.id) >= 12) return res.status(400).json({ message: "O limite é 12 personagens." });
    const name = String(req.body?.name || "").trim().slice(0, 40);
    if (!name) return res.status(400).json({ message: "Dê um nome ao personagem." });
    const character = await dbx.createCharacter(db, {
      id: crypto.randomUUID(),
      userId: user.id,
      name,
      className: String(req.body?.className || "").trim().slice(0, 40),
      serverName: String(req.body?.serverName || "").trim().slice(0, 40),
      level: req.body?.level
    });
    res.status(201).json({ character: dbx.publicCharacter(character), activeCharacterId: (await dbx.getUser(db, user.id)).active_character_id });
  });

  app.patch("/api/characters/:id", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    const name = req.body?.name != null ? String(req.body.name).trim().slice(0, 40) : null;
    if (name != null && !name) return res.status(400).json({ message: "Dê um nome ao personagem." });
    const updated = await dbx.updateCharacter(db, character.id, {
      name,
      className: req.body?.className != null ? String(req.body.className).trim().slice(0, 40) : null,
      serverName: req.body?.serverName != null ? String(req.body.serverName).trim().slice(0, 40) : null,
      level: req.body?.level
    });
    res.json({ character: dbx.publicCharacter(updated) });
  });

  app.delete("/api/characters/:id", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    await dbx.deleteCharacter(db, character.id, user.id);
    res.json({ ok: true, activeCharacterId: (await dbx.getUser(db, user.id)).active_character_id });
  });

  app.post("/api/characters/:id/active", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    await dbx.setActiveCharacter(db, user.id, character.id);
    res.json({ activeCharacterId: character.id });
  });

  app.post("/api/characters/:id/main", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    await dbx.setMainCharacter(db, user.id, character.id);
    res.json(await mePayload(await dbx.getUser(db, user.id)));
  });

  app.put("/api/characters/:id/photo", express.raw({ type: () => true, limit: PHOTO_MAX }), async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    const type = imageType(req.body);
    if (!type) return res.status(400).json({ message: "A foto precisa ser PNG, JPEG ou WebP." });
    const updated = await dbx.setCharacterPhoto(db, character.id, req.body, type);
    res.json({ character: dbx.publicCharacter(updated) });
  });

  app.delete("/api/characters/:id/photo", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    const updated = await dbx.clearCharacterPhoto(db, character.id);
    res.json({ character: dbx.publicCharacter(updated) });
  });

  /* A foto abre para o dono e, se o perfil for público, para quem abrir o perfil. */
  app.get("/api/characters/:id/photo", async (req, res) => {
    const photo = await dbx.getCharacterPhoto(db, req.params.id);
    const viewer = photo && !photo.public_profile ? await currentUser(req) : null;
    if (!photo || (!photo.public_profile && (!viewer || viewer.id !== photo.user_id))) {
      return res.status(404).json({ message: "Foto não encontrada." });
    }
    res.set("Cache-Control", photo.public_profile ? "public, max-age=86400" : "private, max-age=86400");
    res.set("Content-Security-Policy", "default-src 'none'");
    res.type(photo.photo_type).send(photo.photo);
  });

  app.get("/api/characters/:id/state", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    res.json(await dbx.readState(db, character));
  });

  app.put("/api/characters/:id/state", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const character = await ownCharacter(user, req.params.id, res);
    if (!character) return;
    const mode = req.body?.mode || "patch";
    if (!["patch", "union", "replace"].includes(mode)) return res.status(400).json({ message: "Modo de gravação inválido." });
    const result = await dbx.saveProgress(db, character, {
      mode,
      baseRevision: req.body?.baseRevision,
      level: req.body?.level,
      marks: cleanMarks(req.body?.marks),
      notes: cleanNotes(req.body?.notes)
    });
    if (result.conflict) return res.status(409).json({ message: "Este personagem mudou em outro aparelho.", ...result.state });
    res.json(result.state);
  });

  app.get("/api/sets", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    res.json({ sets: (await dbx.listSets(db, user.id)).map(dbx.publicSet) });
  });

  app.post("/api/sets", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (await dbx.countSets(db, user.id) >= 40) return res.status(400).json({ message: "O limite é 40 sets." });
    const title = String(req.body?.title || "").trim().slice(0, 80);
    if (!title) return res.status(400).json({ message: "Dê um nome ao set." });
    const visibility = VISIBILITY.has(req.body?.visibility) ? req.body.visibility : "private";
    let characterId = req.body?.characterId || null;
    if (characterId) {
      const character = await ownCharacter(user, characterId, res);
      if (!character) return;
      characterId = character.id;
    }
    const set = await dbx.createSet(db, {
      id: crypto.randomUUID(),
      userId: user.id,
      characterId,
      title,
      visibility,
      catalogVersion: known.version,
      body: JSON.stringify(cleanSetBody(req.body?.body, known.items))
    });
    res.status(201).json({ set: dbx.publicSet(set) });
  });

  app.patch("/api/sets/:id", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const set = await dbx.getSet(db, req.params.id);
    if (!set || set.user_id !== user.id) return res.status(404).json({ message: "Set não encontrado." });
    const title = req.body?.title != null ? String(req.body.title).trim().slice(0, 80) : null;
    if (title != null && !title) return res.status(400).json({ message: "Dê um nome ao set." });
    let characterId = req.body?.characterId;
    if (characterId) {
      const character = await ownCharacter(user, characterId, res);
      if (!character) return;
      characterId = character.id;
    }
    const visibility = req.body?.visibility != null && VISIBILITY.has(req.body.visibility) ? req.body.visibility : undefined;
    const updated = await dbx.updateSet(db, set.id, {
      title,
      visibility,
      characterId,
      body: req.body?.body != null ? JSON.stringify(cleanSetBody(req.body.body, known.items)) : null
    });
    res.json({ set: dbx.publicSet(updated) });
  });

  app.delete("/api/sets/:id", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const set = await dbx.getSet(db, req.params.id);
    if (!set || set.user_id !== user.id) return res.status(404).json({ message: "Set não encontrado." });
    await dbx.deleteSet(db, set.id);
    res.json({ ok: true });
  });

  app.post("/api/sets/:id/snapshots", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const set = await dbx.getSet(db, req.params.id);
    if (!set || set.user_id !== user.id) return res.status(404).json({ message: "Set não encontrado." });
    const snap = await dbx.createSnapshot(db, {
      id: crypto.randomUUID(),
      setId: set.id,
      userId: user.id,
      revision: set.revision,
      title: set.title,
      body: set.body,
      catalogVersion: set.catalog_version
    });
    res.status(201).json({ snapshot: { id: snap.id, url: `/set/${snap.id}`, revision: snap.revision } });
  });

  app.get("/api/profiles/:id", async (req, res) => {
    const user = await dbx.getUser(db, req.params.id);
    if (!user || !user.public_profile) return res.status(404).json({ message: "Perfil não encontrado." });
    res.json({
      id: user.id,
      displayName: user.display_name,
      characters: (await dbx.listCharacters(db, user.id)).map((row) => ({
        name: row.name, className: row.class_name, serverName: row.server_name, level: row.level,
        photoUrl: dbx.photoUrl(row), main: row.id === user.main_character_id
      })),
      sets: await dbx.publicSets(db, user.id)
    });
  });

  app.get("/u/:id", async (req, res) => {
    const user = await dbx.getUser(db, req.params.id);
    if (!user || !user.public_profile) return res.status(404).type("html").send(page("Perfil privado", "<p>Este perfil não está público.</p>"));
    const rows = (await dbx.listCharacters(db, user.id))
      .sort((a, b) => (b.id === user.main_character_id) - (a.id === user.main_character_id));
    const characters = rows.map((row) => {
      const url = dbx.photoUrl(row);
      const face = url
        ? `<img src="${esc(url)}" alt="" width="48" height="48" style="border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:8px">`
        : "";
      const main = row.id === user.main_character_id ? " · ★ principal" : "";
      return `<li style="list-style:none;margin:6px 0">${face}<b>${esc(row.name)}</b> · nível ${row.level}${row.class_name ? ` · ${esc(row.class_name)}` : ""}${row.server_name ? ` · ${esc(row.server_name)}` : ""}${main}</li>`;
    }).join("");
    const sets = (await dbx.publicSets(db, user.id)).map((set) => `<li>${esc(set.title)}</li>`).join("");
    res.type("html").send(page(user.display_name, `
      <p>Personagens e sets públicos. A lista de quests não aparece aqui.</p>
      <h2>Personagens</h2><ul>${characters || "<li>Nenhum</li>"}</ul>
      <h2>Sets públicos</h2><ul>${sets || "<li>Nenhum</li>"}</ul>`));
  });

  app.get("/set/:id", async (req, res) => {
    const snap = await dbx.getSnapshot(db, req.params.id);
    if (!snap) return res.status(404).type("html").send(page("Set não encontrado", "<p>Este link não existe.</p>"));
    const body = JSON.parse(snap.body);
    const slots = (body.slots || []).map((slot) => `<li>${esc(slot.slot)}${slot.itemId ? `: item ${esc(slot.itemId)}` : ""}</li>`).join("");
    res.type("html").send(page(snap.title, `
      <p>Cópia fixa da revisão ${snap.revision}. Catálogo ${esc(snap.catalog_version)}. Editar o set depois não muda esta página.</p>
      ${body.note ? `<p>${esc(body.note)}</p>` : ""}
      ${slots ? `<ul>${slots}</ul>` : "<p>Ainda sem slots. O construtor entra numa próxima leva.</p>"}`));
  });

  registerDesk(app, { db, root, currentUser, csrfOk, requireUser, notify, limits: lim, hits });

  app.get("/", (req, res) => {
    res.sendFile(path.join(root, "wakfu-jornada.html"));
  });
  app.get("/conta.js", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.type("js").sendFile(path.join(root, "conta.js"));
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.too.large") {
      return res.status(413).json({ message: "O arquivo passou do tamanho permitido." });
    }
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ message: "Os dados enviados vieram tortos." });
    }
    console.error(error);
    res.status(500).json({ message: "Não consegui concluir isso agora." });
  });

  return app;
}
