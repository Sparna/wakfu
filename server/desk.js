import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import * as dbx from "./db.js";
import { MEDIA_URL, imageType } from "./images.js";
import { ROLES, canApproveEdits, canGrant, canSubmit, publishesImmediately, roleLabel } from "./roles.js";

const VIDEO_HOSTS = new Set(["youtube.com", "youtu.be", "m.youtube.com", "twitch.tv"]);
const UPLOAD_MAX = 1024 * 1024;

function esc(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
}

export function loadLibrary(root) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, "data", name), "utf8"));
  return { classes: read("classes.json"), dungeons: read("dungeons.json") };
}

function applyText(view, body, fields) {
  for (const field of fields) {
    if (body[field]) view[field] = body[field];
  }
}

function pushMedia(view, body) {
  for (const item of body.media || []) view.media.push(item);
}

export function presentClass(base, edits) {
  const view = { ...base, videos: [], media: [] };
  for (const edit of edits) {
    const body = JSON.parse(edit.body);
    if (edit.kind === "class_text") {
      applyText(view, body, ["summary", "position", "combo"]);
      pushMedia(view, body);
    }
    if (edit.kind === "video") {
      view.videos.push(body);
      view.media.push({ type: "video", url: body.url, title: body.title, note: body.note || "" });
    }
  }
  return view;
}

export function presentDungeon(base, edits) {
  const view = { ...base, videos: [], media: [] };
  for (const edit of edits) {
    const body = JSON.parse(edit.body);
    if (edit.kind === "dungeon_text") {
      applyText(view, body, ["approach", "boss", "bossNote"]);
      pushMedia(view, body);
    }
    if (edit.kind === "video") {
      view.videos.push(body);
      view.media.push({ type: "video", url: body.url, title: body.title, note: body.note || "" });
    }
  }
  return view;
}

function cleanVideo(body) {
  const url = String(body?.url || "").trim();
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
  if (!url.startsWith("https://") || !VIDEO_HOSTS.has(host)) return null;
  const title = String(body?.title || "").trim().slice(0, 80);
  if (!title) return null;
  return { url, title, note: String(body?.note || "").trim().slice(0, 500) };
}

function cleanMedia(list) {
  if (list == null) return { items: [] };
  if (!Array.isArray(list)) return { error: "A lista de imagens e vídeos veio torta." };
  if (list.length > 20) return { error: "O limite é 20 imagens e vídeos nesta edição." };
  const items = [];
  for (const item of list) {
    const type = item?.type === "video" ? "video" : item?.type === "image" ? "image" : "";
    const url = String(item?.url || "").trim();
    if (!type) return { error: "Cada item precisa ser imagem ou vídeo." };
    /* Imagem só a enviada pela oficina: nada de link de outro site. */
    if (type === "image" && !MEDIA_URL.test(url)) {
      return { error: "Envie a imagem pelo botão da oficina. Links de imagem de outros sites não entram." };
    }
    if (type === "video") {
      let host = "";
      try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { host = ""; }
      if (!url.startsWith("https://") || url.length > 500 || !VIDEO_HOSTS.has(host)) {
        return { error: "O vídeo precisa ser um link https de YouTube ou Twitch." };
      }
    }
    const title = String(item?.title || "").trim().slice(0, 80) || (type === "video" ? "Vídeo" : "Imagem");
    items.push({ type, url, title, note: String(item?.note || "").trim().slice(0, 500) });
  }
  return { items };
}

function cleanText(body, fields) {
  const out = {};
  let any = false;
  for (const field of fields) {
    out[field] = String(body?.[field] || "").trim().slice(0, 2000);
    if (out[field]) any = true;
  }
  const media = cleanMedia(body?.media);
  if (media.error) return { error: media.error };
  if (media.items.length) {
    out.media = media.items;
    any = true;
  }
  return any ? out : null;
}

function mediaHtml(items) {
  return items.map((item) => item.type === "image"
    ? `<figure class="shot"><img src="${esc(item.url)}" alt="${esc(item.title)}" referrerpolicy="no-referrer">${item.title && item.title !== "Imagem" ? `<figcaption class="muted">${esc(item.title)}</figcaption>` : ""}</figure>`
    : `<p><a href="${esc(item.url)}">${esc(item.title)}</a>${item.note ? ` — ${esc(item.note)}` : ""}</p>`
  ).join("");
}

function layout(title, body) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  body{margin:0;font-family:"Segoe UI",sans-serif;background:#f3eedb;color:#103636;line-height:1.5}
  header,main{max-width:880px;margin:0 auto;padding:18px 16px}
  header{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  a{color:#1d8279;font-weight:700}
  .card{background:#fffaf0;border:1px solid #d8cdaa;border-radius:16px;padding:14px 16px;margin:12px 0}
  .muted{color:#4b6763} .chip{display:inline-block;border-radius:99px;padding:2px 8px;background:#f5e6c4;color:#9a6300;font-size:.85rem}
  h1{font-size:1.8rem;margin:0 0 8px} h2{font-size:1.2rem}
  ul{padding-left:1.1rem}
  .shot{margin:12px 0} .shot img{max-width:100%;height:auto;border-radius:12px;display:block}
  .media-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0}
  .media-row input{flex:1 1 180px}
  .media-row .pick input{position:absolute;opacity:0;width:1px;height:1px}
  .media-row .pick span{display:inline-block;border:1px dashed #1d8279;border-radius:10px;padding:4px 10px;cursor:pointer;color:#1d8279;font-weight:700}
  .media-thumb{width:64px;height:64px;object-fit:cover;border-radius:8px;border:1px solid #d8cdaa}
  .review{border:1px solid #d8cdaa;border-radius:12px;padding:10px 12px;margin:10px 0;background:#fff}
  .review h4{margin:0 0 2px;font-size:1.05rem} .review p{margin:4px 0}
  .review .field{margin:8px 0} .review .field>span{font-size:.85rem}
  .media-view{padding-left:1.2rem} .media-view li{margin:6px 0}
  .media-view img{display:block;max-width:240px;max-height:160px;border-radius:8px;border:1px solid #d8cdaa}
  .decide{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px} .decide input{flex:1 1 220px}
</style></head><body>
<header>
  <a href="/">Jornada</a>
  <a href="/classes">Classes</a>
  <a href="/dungeons">Dungeons</a>
  <a href="/oficina">Oficina</a>
</header>
<main>${body}</main>
</body></html>`;
}

function publicEdit(row) {
  return {
    id: row.id,
    authorId: row.author_id,
    authorName: row.author_name || "",
    kind: row.kind,
    targetId: row.target_id,
    title: row.title,
    body: JSON.parse(row.body),
    status: row.status,
    reviewNote: row.review_note,
    createdAt: row.created_at
  };
}

export function registerDesk(app, { db, root, currentUser, csrfOk, requireUser, notify = async () => ({ delivered: false }), limits, hits }) {
  const library = loadLibrary(root);
  const allowEdit = hits(60 * 60 * 1000, limits.editsPerHour);
  const allowUpload = hits(60 * 60 * 1000, limits.uploadsPerHour);

  function targetOf(kind, id) {
    if (kind === "class_text" || (kind === "video" && library.classes.some((item) => item.id === id))) {
      return library.classes.find((item) => item.id === id) || null;
    }
    return library.dungeons.find((item) => item.id === id) || null;
  }

  async function classView(id) {
    const base = library.classes.find((item) => item.id === id);
    if (!base) return null;
    return presentClass(base, await dbx.approvedEdits(db, id));
  }

  async function dungeonView(id) {
    const base = library.dungeons.find((item) => item.id === id);
    if (!base) return null;
    return presentDungeon(base, await dbx.approvedEdits(db, id));
  }

  app.get("/api/classes", (req, res) => {
    res.json({ classes: library.classes.map((item) => ({ id: item.id, name: item.name, elements: item.elements })) });
  });
  app.get("/api/classes/:id", async (req, res) => {
    const view = await classView(req.params.id);
    if (!view) return res.status(404).json({ message: "Classe não encontrada." });
    res.json(view);
  });
  app.get("/api/dungeons", (req, res) => {
    res.json({ dungeons: library.dungeons.map((item) => ({ id: item.id, name: item.name, level: item.level, boss: item.boss })) });
  });
  app.get("/api/dungeons/:id", async (req, res) => {
    const view = await dungeonView(req.params.id);
    if (!view) return res.status(404).json({ message: "Dungeon não encontrada." });
    res.json(view);
  });

  app.get("/api/role-requests", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    res.json({
      requests: (await dbx.listRoleRequests(db, user)).map((row) => ({
        id: row.id, userId: row.user_id, userName: row.user_name || "", userEmail: canApproveEdits(user.role) ? row.user_email || "" : "",
        role: row.requested_role, roleLabel: roleLabel(row.requested_role),
        message: row.message, status: row.status, reviewNote: row.review_note, createdAt: row.created_at
      }))
    });
  });

  app.post("/api/role-requests", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const role = String(req.body?.role || "");
    if (!ROLES[role] || role === "usuario" || role === user.role) {
      return res.status(400).json({ message: "Escolha um perfil diferente do seu." });
    }
    const message = String(req.body?.message || "").trim().slice(0, 500);
    if (message.length < 10) return res.status(400).json({ message: "Conte em poucas linhas por que você quer esse perfil." });
    if (await dbx.pendingRoleRequest(db, user.id)) return res.status(400).json({ message: "Você já tem um pedido em aberto." });
    const created = await dbx.createRoleRequest(db, { id: crypto.randomUUID(), userId: user.id, role, message });
    res.status(201).json({ id: created.id, status: created.status });
  });

  app.post("/api/role-requests/:id/review", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const request = await dbx.getRoleRequest(db, req.params.id);
    if (!request || request.status !== "pending") return res.status(404).json({ message: "Pedido não encontrado." });
    if (request.user_id === user.id) return res.status(400).json({ message: "Outra pessoa revisa o seu pedido." });
    if (!canGrant(user.role, request.requested_role)) return res.status(403).json({ message: "Seu perfil não concede esse papel." });
    const decision = req.body?.decision === "approve" ? "approved" : req.body?.decision === "reject" ? "rejected" : "";
    if (!decision) return res.status(400).json({ message: "A decisão é aprovar ou recusar." });
    const saved = await dbx.reviewRoleRequest(db, request, user.id, decision, String(req.body?.note || "").slice(0, 300));
    res.json({ id: saved.id, status: saved.status });
  });

  app.get("/api/edits", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    res.json({ edits: (await dbx.listEdits(db, user)).map(publicEdit) });
  });

  app.post("/api/edits", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const kind = String(req.body?.kind || "");
    const targetId = String(req.body?.targetId || "");
    const target = targetOf(kind, targetId);
    if (!target) return res.status(400).json({ message: "Escolha uma classe ou uma dungeon que existe." });
    const textFields = kind === "class_text" ? ["summary", "position", "combo"] : ["approach", "boss", "bossNote"];
    let body = null;
    if (kind === "video") body = cleanVideo(req.body?.body);
    if (kind === "class_text" || kind === "dungeon_text") body = cleanText(req.body?.body, textFields);
    if (body?.error) return res.status(400).json({ message: body.error });
    if (!body) return res.status(400).json({ message: "Escreva o texto ou inclua imagem https e vídeo de YouTube ou Twitch." });
    const prose = kind !== "video" && textFields.some((field) => body[field]);
    const mediaOnly = kind !== "video" && !prose && body.media?.length;
    if (!canSubmit(user.role, kind) && !(user.role === "videomaker" && mediaOnly)) {
      return res.status(403).json({ message: "Seu perfil não envia esse tipo de edição." });
    }
    const images = (body.media || []).filter((item) => item.type === "image").map((item) => item.url.match(MEDIA_URL)[1]);
    if (!await dbx.uploadsExist(db, images)) {
      return res.status(400).json({ message: "Uma das imagens não foi encontrada. Envie de novo pelo botão da oficina." });
    }
    if (user.role !== "admin" && !allowEdit(user.id)) {
      return res.status(429).json({ message: "Muitas edições seguidas. Espere um pouco antes de enviar outra." });
    }
    const live = publishesImmediately(user.role);
    const edit = await dbx.createEdit(db, {
      id: crypto.randomUUID(),
      authorId: user.id,
      kind,
      targetId,
      title: String(req.body?.title || target.name).trim().slice(0, 80) || target.name,
      body: JSON.stringify(body),
      status: live ? "approved" : "pending",
      reviewerId: live ? user.id : null,
      reviewedAt: live ? new Date().toISOString() : null
    });
    if (!live) {
      const kindLabel = { class_text: "texto de classe", dungeon_text: "texto de dungeon", video: "vídeo" }[kind] || kind;
      await notify({
        subject: `Edição para aprovar: ${edit.title}`,
        text: `${user.display_name} (${user.email}) enviou um ${kindLabel} em ${target.name}.\n\n${edit.title}\n\nAprove ou recuse na oficina:\n${req.protocol}://${req.get("host")}/oficina\n`
      });
    }
    res.status(201).json(publicEdit(edit));
  });

  app.post("/api/edits/:id/review", async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (!canApproveEdits(user.role)) return res.status(403).json({ message: "Só admin e editor sênior aprovam edição." });
    const edit = await dbx.getEdit(db, req.params.id);
    if (!edit || edit.status !== "pending") return res.status(404).json({ message: "Edição não encontrada." });
    if (edit.author_id === user.id) return res.status(400).json({ message: "Outra pessoa revisa a sua edição." });
    const decision = req.body?.decision === "approve" ? "approved" : req.body?.decision === "reject" ? "rejected" : "";
    if (!decision) return res.status(400).json({ message: "A decisão é aprovar ou recusar." });
    const saved = await dbx.reviewEdit(db, edit.id, user.id, decision, String(req.body?.note || "").slice(0, 300));
    res.json(publicEdit(saved));
  });

  /* Imagens das edições ficam no próprio site. Qualquer perfil que edita pode enviar. */
  app.post("/api/uploads", express.raw({ type: () => true, limit: UPLOAD_MAX }), async (req, res) => {
    if (!csrfOk(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (!user.role || user.role === "usuario") return res.status(403).json({ message: "Só quem edita envia imagens." });
    const type = imageType(req.body);
    if (!type) return res.status(400).json({ message: "A imagem precisa ser PNG, JPEG ou WebP." });
    if (user.role !== "admin" && !allowUpload(user.id)) {
      return res.status(429).json({ message: "Muitas imagens seguidas. Espere um pouco." });
    }
    const id = crypto.randomUUID();
    await dbx.createUpload(db, { id, userId: user.id, type, bytes: req.body });
    res.status(201).json({ id, url: `/media/${id}` });
  });

  app.get("/media/:id", async (req, res) => {
    const match = `/media/${req.params.id}`.match(MEDIA_URL);
    const file = match ? await dbx.getUpload(db, match[1]) : null;
    if (!file) return res.status(404).type("text").send("Imagem não encontrada.");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Content-Security-Policy", "default-src 'none'");
    res.type(file.type).send(file.bytes);
  });

  app.get("/classes", (req, res) => {
    const cards = library.classes.map((item) =>
      `<article class="card"><h2><a href="/classes/${esc(item.id)}">${esc(item.name)}</a></h2><p class="muted">${esc(item.elements)}</p><p>${esc(item.summary)}</p></article>`
    ).join("");
    res.type("html").send(layout("Classes", `<h1>Guia de classe</h1><p class="muted">Cada classe tem introdução, mecânica, skills, passivas e combos. Skills e combos entram um por um. Vídeo e texto de patch passam pela oficina.</p>${cards}`));
  });

  app.get("/classes/:id", async (req, res) => {
    const view = await classView(req.params.id);
    if (!view) return res.status(404).type("html").send(layout("Classe", "<p>Classe não encontrada.</p>"));
    const ask = `<p class="muted">Ainda não temos nada aqui :( quer ajudar? Se <a href="/cadastro">cadastre</a> e seja um editor! É rápido e fácil!</p>`;
    const shots = mediaHtml(view.media || []);
    const passives = (view.passives || []).map((item) =>
      `<li><b>${esc(item.name)}</b>${item.line ? ` · ${esc(item.line)}` : ""}${item.text ? ` — ${esc(item.text)}` : ""}</li>`
    ).join("");
    res.type("html").send(layout(view.name, `
      <h1>${esc(view.name)}</h1>
      <p class="muted">${esc(view.elements)}</p>
      <article class="card"><h2>Introdução</h2>${view.summary ? `<p>${esc(view.summary)}</p>` : ask}</article>
      <article class="card"><h2>Mecânica</h2>${view.mechanic ? `<p>${esc(view.mechanic)}</p>` : ""}${view.position ? `<p>${esc(view.position)}</p>` : ""}${view.mechanic || view.position ? "" : ask}</article>
      <article class="card"><h2>Skills</h2>${ask}</article>
      <article class="card"><h2>Passivas</h2>${passives ? `<ul>${passives}</ul>${view.passivesNote ? `<p class="muted">${esc(view.passivesNote)}</p>` : ""}` : ask}</article>
      <article class="card"><h2>Combos</h2>${view.combo ? `<p>${esc(view.combo)}</p>` : ask}</article>
      <article class="card"><h2>Imagens e vídeos</h2>${shots || ask}</article>
      <p><a href="/classes">Todas as classes</a></p>`));
  });

  app.get("/dungeons", (req, res) => {
    const cards = library.dungeons.map((item) =>
      `<article class="card"><h2><a href="/dungeons/${esc(item.id)}">${esc(item.name)}</a></h2><p>Nível ${item.level} · ${esc(item.zone)}</p><p>Chefe: <b>${esc(item.boss)}</b>${item.bossSure ? "" : ' <span class="chip">a confirmar</span>'}</p></article>`
    ).join("");
    res.type("html").send(layout("Dungeons", `<h1>Dungeon completer</h1><p class="muted">Cada ficha diz onde a masmorra entra na jornada e qual é o chefe equivalente. O padrão da luta cresce por edição aprovada.</p>${cards}`));
  });

  app.get("/dungeons/:id", async (req, res) => {
    const view = await dungeonView(req.params.id);
    if (!view) return res.status(404).type("html").send(layout("Dungeon", "<p>Dungeon não encontrada.</p>"));
    const shots = mediaHtml(view.media || []);
    res.type("html").send(layout(view.name, `
      <h1>${esc(view.name)}</h1>
      <p>Nível ${view.level} · ${esc(view.zone)}</p>
      <p>Chefe equivalente: <b>${esc(view.boss)}</b>${view.bossSure ? "" : ' <span class="chip">a confirmar</span>'}</p>
      <article class="card"><h2>Por que fazer</h2><p>${esc(view.why)}</p></article>
      <article class="card"><h2>Como entrar</h2><p>${esc(view.approach)}</p></article>
      <article class="card"><h2>O chefe</h2><p>${esc(view.bossNote)}</p></article>
      ${shots ? `<article class="card"><h2>Imagens e vídeos</h2>${shots}</article>` : ""}
      <p><a href="/oficina">Propor uma edição</a></p>`));
  });

  app.get("/oficina", (req, res) => {
    const options = [
      ...library.classes.map((item) => `<option value="class:${esc(item.id)}">${esc(item.name)} (classe)</option>`),
      ...library.dungeons.map((item) => `<option value="dungeon:${esc(item.id)}">${esc(item.name)} (dungeon)</option>`)
    ].join("");
    const roles = Object.entries(ROLES).filter(([id]) => id !== "usuario" && id !== "editor_junior").map(([id, label]) =>
      `<option value="${esc(id)}">${esc(label)}</option>`).join("");
    res.type("html").send(layout("Oficina", `
      <h1>Oficina</h1>
      <p class="muted" id="who">Carregando a conta…</p>
      <article class="card" id="requestCard" hidden>
        <h2>Pedir um perfil</h2>
        <p class="muted">Usuário guarda a jornada e as builds. Editor júnior se pede em Meu personagem e entra na hora. Tradutor e VideoMaker pedem aqui e esperam aprovação. Editor sênior e admin também. Sênior aprova tradutor e VideoMaker. Só admin entrega o perfil de sênior ou de admin. Texto e vídeo de júnior, tradutor e VideoMaker ficam parados até a aprovação, e o admin recebe um e-mail.</p>
        <form id="requestForm">
          <p><select id="requestRole">${roles}</select></p>
          <p><textarea id="requestMessage" maxlength="500" required placeholder="Por que este perfil" style="width:100%;min-height:80px"></textarea></p>
          <p><button type="submit">Enviar pedido</button></p>
        </form>
        <p id="requestMsg"></p>
      </article>
      <article class="card" id="editCard" hidden>
        <h2>Propor edição</h2>
        <form id="editForm">
          <p><select id="editTarget">${options}</select></p>
          <p><input id="editTitle" maxlength="80" placeholder="Título" style="width:100%"></p>
          <p><textarea id="editSummary" maxlength="2000" placeholder="Texto da ficha" style="width:100%;min-height:90px"></textarea></p>
          <div id="mediaList"></div>
          <p>
            <button type="button" id="addImage">Adicionar imagem</button>
            <button type="button" id="addVideo">Adicionar vídeo</button>
          </p>
          <p class="muted">Pode ter várias imagens e vários vídeos. A imagem sobe do seu computador para o site; o vídeo é um link do YouTube ou da Twitch. A ordem da lista é a ordem na ficha.</p>
          <p><button type="submit">Enviar</button></p>
        </form>
        <p id="editMsg"></p>
      </article>
      <article class="card"><h2>Fila</h2><div id="queue"><p class="muted">Entre na jornada para ver os seus pedidos.</p></div></article>
      <script src="/oficina.js"></script>`));
  });

  app.get("/oficina.js", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.type("js").sendFile(path.join(root, "oficina.js"));
  });
}
