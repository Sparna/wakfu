/* Conta, personagens e sync. O guia segue no navegador se isto falhar. */
(function () {
  const wk = window.wk;
  if (!wk) return;

  const KEY_CHAR = "wk-jornada-personagem";
  const KEY_REV = "wk-jornada-rev";
  let session = null;
  let revision = Number(localStorage.getItem(KEY_REV) || 0);
  let activeId = localStorage.getItem(KEY_CHAR) || "";
  let pendingMarks = new Map();
  let pendingNotes = new Map();
  let pendingLevel = false;
  let timer = 0;
  let syncProblem = "";
  let remoteState = null;
  let applying = false;
  let sets = [];

  const $ = (id) => document.getElementById(id);
  const esc = (value) => wk.esc(value == null ? "" : value);

  function csrf() {
    const match = document.cookie.match(/(?:^|; )wk_csrf=([^;]*)/);
    return match ? decodeURIComponent(match[1]) : "";
  }

  async function api(method, url, body, extra) {
    const headers = {};
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-csrf"] = csrf();
    }
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers,
      body: method === "GET" || body == null ? undefined : JSON.stringify(body),
      keepalive: !!(extra && extra.keepalive)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { message: text }; }
    if (!res.ok) {
      const error = new Error((data && data.message) || "Não consegui falar com a conta.");
      error.status = res.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  const GOOD_ID = /^[a-zA-Z0-9_-]{1,80}$/;

  function markOf(id) {
    return { id, done: !!wk.done[id], at: wk.markedAt[id] || new Date().toISOString() };
  }

  function noteOf(id) {
    return { id, body: wk.notes[id] || "", at: wk.notesAt[id] || new Date().toISOString() };
  }

  function localMarks() {
    const ids = new Set([...Object.keys(wk.done || {}), ...Object.keys(wk.markedAt || {})]);
    return [...ids].filter((id) => GOOD_ID.test(id)).map(markOf);
  }

  function localNotes() {
    const ids = new Set([...Object.keys(wk.notes || {}), ...Object.keys(wk.notesAt || {})]);
    return [...ids].filter((id) => GOOD_ID.test(id)).map(noteOf);
  }

  function sameProgress(state) {
    const remoteDone = new Set(state.marks.filter((mark) => mark.done).map((mark) => mark.id));
    const localDone = new Set(Object.keys(wk.done).filter((id) => wk.done[id]));
    if (remoteDone.size !== localDone.size) return false;
    for (const id of localDone) if (!remoteDone.has(id)) return false;
    if (Number(state.level) !== Number(wk.level)) return false;
    if (state.notes.length !== Object.keys(wk.notes).length) return false;
    for (const note of state.notes) if ((wk.notes[note.id] || "") !== note.body) return false;
    return true;
  }

  function applyState(state) {
    applying = true;
    try {
      const done = {};
      const markedAt = {};
      for (const mark of state.marks || []) {
        if (mark.done) done[mark.id] = true;
        if (mark.at) markedAt[mark.id] = mark.at;
      }
      const notes = {};
      const notesAt = {};
      for (const note of state.notes || []) {
        if (note.body) notes[note.id] = note.body;
        if (note.at) notesAt[note.id] = note.at;
      }
      wk.done = done;
      wk.markedAt = markedAt;
      wk.notes = notes;
      wk.notesAt = notesAt;
      wk.level = state.level;
      wk.save("wk-jornada-feitas", done);
      wk.save("wk-jornada-quando", markedAt);
      wk.save("wk-jornada-notas", notes);
      wk.save("wk-jornada-notas-quando", notesAt);
      wk.save("wk-jornada-nivel", state.level);
      revision = state.revision;
      localStorage.setItem(KEY_REV, String(state.revision));
      if (activeId) localStorage.setItem(KEY_CHAR, activeId);
      wk.refresh();
    } finally {
      applying = false;
    }
  }

  function paintButton() {
    const btn = $("contaBtn");
    if (!btn) return;
    if (!session) {
      btn.textContent = "Entrar";
      btn.title = syncProblem || "Entrar para levar o progresso a outro aparelho";
      return;
    }
    const character = (session.characters || []).find((item) => item.id === activeId)
      || (session.characters || []).find((item) => item.id === session.activeCharacterId);
    const name = character ? character.name : "Conta";
    btn.innerHTML = (character ? avatar(character, "conta-ava") : "") + `<span>${esc(syncProblem ? name + " · pendente" : name)}</span>`;
    btn.title = syncProblem || "Progresso deste personagem";
  }

  /* Foto do personagem, ou a inicial do nome num círculo. */
  function avatar(character, cls) {
    if (character.photoUrl) return `<img class="${cls}" src="${esc(character.photoUrl)}" alt="">`;
    const letter = (String(character.name || "?").trim()[0] || "?").toUpperCase();
    return `<span class="${cls} ini" aria-hidden="true">${esc(letter)}</span>`;
  }

  /* Corta no centro e reduz para 256×256 antes de enviar. */
  async function shrinkPhoto(file) {
    if (!/^image\//.test(file.type)) throw new Error("Escolha uma imagem.");
    const bitmap = await createImageBitmap(file);
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    canvas.getContext("2d").drawImage(bitmap,
      (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.85));
    if (blob && blob.type === "image/webp") return blob;
    return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  }

  async function uploadPhoto(id, file) {
    const blob = await shrinkPhoto(file);
    const res = await fetch("/api/characters/" + id + "/photo", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": blob.type, "x-csrf": csrf() },
      body: blob
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Não consegui salvar a foto.");
    return data.character;
  }

  function replaceCharacter(character) {
    session.characters = (session.characters || []).map((item) => item.id === character.id ? character : item);
  }

  function statusText() {
    if (syncProblem) return syncProblem;
    if (!session) return "Salvo neste navegador. A conta leva o personagem para outro aparelho.";
    return "Salvo na conta deste personagem.";
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { flush(); }, 400);
  }

  async function flush(extra) {
    if (!session || !activeId) return;
    if (!pendingMarks.size && !pendingNotes.size && !pendingLevel) return;
    const marks = [...pendingMarks.values()];
    const notes = [...pendingNotes.values()];
    const sendLevel = pendingLevel;
    pendingMarks = new Map();
    pendingNotes = new Map();
    pendingLevel = false;
    try {
      const state = await api("PUT", "/api/characters/" + activeId + "/state", {
        mode: "patch",
        baseRevision: revision,
        level: sendLevel ? wk.level : undefined,
        marks,
        notes
      }, extra);
      revision = state.revision;
      localStorage.setItem(KEY_REV, String(revision));
      syncProblem = "";
    } catch (error) {
      for (const mark of marks) pendingMarks.set(mark.id, mark);
      for (const note of notes) pendingNotes.set(note.id, note);
      if (sendLevel) pendingLevel = true;
      syncProblem = "Não consegui salvar na conta. Continua neste navegador.";
    }
    paintButton();
    const line = $("syncLine");
    if (line) line.textContent = statusText();
  }

  /* Manda só o que mudou: uma marca, uma anotação ou o nível. Sem argumento, manda tudo. */
  window.contaAfterLocal = function (kind, id) {
    if (applying || !session || !activeId) return;
    if (kind === "mark" && GOOD_ID.test(id)) {
      pendingMarks.set(id, markOf(id));
    } else if (kind === "note" && GOOD_ID.test(id)) {
      pendingNotes.set(id, noteOf(id));
    } else if (kind === "level") {
      pendingLevel = true;
    } else {
      pendingLevel = true;
      for (const mark of localMarks()) pendingMarks.set(mark.id, mark);
      for (const note of localNotes()) pendingNotes.set(note.id, note);
    }
    schedule();
  };

  async function reloadMe() {
    session = await api("GET", "/api/me");
    const listed = await api("GET", "/api/sets");
    sets = listed.sets || [];
    paintButton();
  }

  /* Neste aparelho abre o personagem que já estava nele; num aparelho novo, o principal. */
  function pickCharacter() {
    const list = session.characters || [];
    const bound = localStorage.getItem(KEY_CHAR) || "";
    return list.find((item) => item.id === bound)
      || list.find((item) => item.id === session.mainCharacterId)
      || list.find((item) => item.id === session.activeCharacterId)
      || list[0];
  }

  async function reconcile() {
    let character = pickCharacter();
    if (character && character.id !== session.activeCharacterId) {
      await api("POST", "/api/characters/" + character.id + "/active");
      session.activeCharacterId = character.id;
    }
    if (!character) {
      const created = await api("POST", "/api/characters", { name: "Meu personagem", level: wk.level });
      character = created.character;
      session.characters = [character];
      session.activeCharacterId = character.id;
      session.mainCharacterId = character.id;
      activeId = character.id;
      const state = await api("PUT", "/api/characters/" + character.id + "/state", {
        mode: "union", level: wk.level, marks: localMarks(), notes: localNotes()
      });
      applyState(state);
      return;
    }
    const state = await api("GET", "/api/characters/" + character.id + "/state");
    const bound = localStorage.getItem(KEY_CHAR) || "";
    activeId = character.id;
    if (bound && bound !== character.id) {
      applyState(state);
      return;
    }
    if (sameProgress(state)) {
      revision = state.revision;
      localStorage.setItem(KEY_REV, String(revision));
      localStorage.setItem(KEY_CHAR, character.id);
      return;
    }
    const localHas = Object.keys(wk.done).some((id) => wk.done[id]) || Number(wk.level) > 1 || Object.keys(wk.notes).length > 0;
    const remoteHas = state.marks.some((mark) => mark.done) || Number(state.level) > 1 || state.notes.length > 0;
    if (!localHas) { applyState(state); return; }
    if (!remoteHas) {
      const next = await api("PUT", "/api/characters/" + character.id + "/state", {
        mode: "union", level: wk.level, marks: localMarks(), notes: localNotes()
      });
      applyState(next);
      return;
    }
    remoteState = state;
    openConta();
  }

  function render() {
    const body = $("contaBody");
    if (!body) return;
    if (!session) {
      body.innerHTML = `<p class="sync-msg" id="syncLine">${esc(statusText())}</p>
        <form class="conta-card" id="loginForm">
          <h3>Entrar</h3>
          <p class="small muted">O guia continua aberto sem conta. O e-mail só serve para achar o seu progresso.</p>
          <input id="loginEmail" type="email" required maxlength="200" placeholder="seu e-mail" autocomplete="username">
          <input id="loginPassword" type="password" maxlength="200" placeholder="senha" autocomplete="current-password">
          <div class="conta-row">
            <button class="tbtn" type="submit">Entrar</button>
            <button class="tbtn" type="button" id="linkBtn">Receber link</button>
            <a class="tbtn" href="/cadastro">Criar conta</a>
          </div>
          <p class="small" id="loginMsg"></p>
        </form>`;
      $("loginForm").addEventListener("submit", onLogin);
      $("linkBtn").addEventListener("click", () => sendLink());
      return;
    }
    const characters = session.characters || [];
    const merge = remoteState ? `<section class="conta-card">
      <h3>Tem progresso neste navegador e na conta</h3>
      <p class="small">Juntar marca as quests dos dois lados e fica com o nível mais alto. As outras opções substituem um lado.</p>
      <div class="conta-row">
        <button class="tbtn" type="button" id="mergeUnion">Juntar</button>
        <button class="tbtn" type="button" id="mergeDevice">Ficar com este aparelho</button>
        <button class="tbtn" type="button" id="mergeAccount">Ficar com a conta</button>
      </div>
    </section>` : "";
    body.innerHTML = `<p class="sync-msg" id="syncLine">${esc(statusText())}</p>
      ${merge}
      <section class="conta-card">
        <h3>Seus personagens <span class="small muted">${characters.length} de 12</span></h3>
        <p class="small muted">Cada personagem tem o próprio progresso. O principal abre primeiro num aparelho novo e aparece em destaque no seu perfil.</p>
        <div class="char-grid" id="charList">${characterCards(characters) || "<p class='small muted'>Nenhum ainda.</p>"}</div>
        <p class="small" id="charMsg"></p>
        <h3>Novo personagem</h3>
        <form id="charForm" class="conta-grid">
          <input id="charName" required maxlength="40" placeholder="Nome">
          <input id="charClass" maxlength="40" list="classList" placeholder="Classe">
          <datalist id="classList">${["Iop","Cra","Feca","Sacrier","Eniripsa","Sadida","Osamodas","Ecaflip","Enutrof","Sram","Xelor","Pandawa","Roublard","Zobal","Steamer","Eliotrope","Huppermage","Ouginak","Beléfone"].map((name) => `<option value="${esc(name)}">`).join("")}</datalist>
          <input id="charServer" maxlength="40" placeholder="Servidor">
          <input id="charLevel" type="number" min="1" max="245" value="${Number(wk.level) || 1}" aria-label="Nível">
          <button class="tbtn" type="submit">Novo personagem</button>
        </form>
        <p class="small muted">Um personagem novo começa sem as quests do atual. Tema, página aberta e menu ficam neste aparelho.</p>
      </section>
      <section class="conta-card">
        <h3>Sets</h3>
        <p class="small muted">O construtor de slots vem depois. O set já fica na conta, privado, e o link guarda uma cópia que não muda quando você editar.</p>
        <ul class="mini" id="setList">${sets.map((set) =>
          `<li><b>${esc(set.title)}</b> · ${esc(set.visibility)} <button class="tbtn" type="button" data-share="${esc(set.id)}">Gerar link</button></li>`
        ).join("") || "<li class='empty'>Nenhum set ainda.</li>"}</ul>
        <form id="setForm" class="conta-grid">
          <input id="setTitle" required maxlength="80" placeholder="Nome do set">
          <select id="setVis"><option value="private">Privado</option><option value="link">Só por link</option><option value="public">Público</option></select>
          <input id="setNote" maxlength="500" placeholder="Anotação">
          <button class="tbtn" type="submit">Salvar set</button>
        </form>
        <p class="small" id="setMsg"></p>
      </section>
      <section class="conta-card">
        <h3>${esc(session.user.displayName)}</h3>
        <p class="small muted">${esc(session.user.email)} · ${esc(session.user.roleLabel || "Usuário")}</p>
        <p class="small"><a href="/oficina">Oficina</a></p>
        ${session.user.role === "usuario" ? `<p class="small">Editor júnior propõe texto de classe e de dungeon. O perfil entra na hora. Cada edição espera aprovação, e o admin recebe um e-mail.</p>
        <button class="tbtn" type="button" id="juniorBtn">Virar editor júnior</button>
        <p class="small" id="juniorMsg"></p>` : session.user.role === "editor_junior" ? `<p class="small">Suas edições na oficina ficam paradas até um admin ou editor sênior aprovar. O admin recebe um e-mail a cada envio.</p>` : ""}
        <label class="done-box"><input type="checkbox" id="pubCheck" ${session.user.publicProfile ? "checked" : ""}> Perfil público</label>
        <p class="small muted">Mostra seu nome, os personagens e os sets públicos. A lista de quests continua só sua.</p>
        <p class="small" id="pubLink">${session.user.publicProfile ? `<a href="/u/${esc(session.user.id)}">Abrir perfil</a>` : ""}</p>
        <div class="conta-row">
          <button class="tbtn" type="button" id="passwordOpen">${session.user.hasPassword ? "Trocar senha" : "Definir senha"}</button>
        </div>
        <p class="small" id="passwordNote"></p>
        <div class="conta-row">
          <button class="tbtn" type="button" id="exportBtn">Baixar JSON</button>
          <button class="tbtn" type="button" id="logoutBtn">Sair</button>
        </div>
        <form id="deleteForm" class="conta-row">
          <input id="deleteConfirm" placeholder="APAGAR" maxlength="10" aria-label="Escreva APAGAR para apagar a conta">
          <button class="tbtn" type="submit">Apagar conta</button>
        </form>
      </section>`;
    for (const button of body.querySelectorAll("[data-act]")) {
      button.addEventListener("click", () => onCharAction(button.dataset.act, button.dataset.id));
    }
    for (const input of body.querySelectorAll("input[data-photo]")) {
      input.addEventListener("change", () => onPhoto(input.dataset.photo, input));
    }
    for (const form of body.querySelectorAll("form[data-edit]")) {
      form.addEventListener("submit", (event) => onEditCharacter(event, form));
    }
    for (const button of body.querySelectorAll("[data-share]")) {
      button.addEventListener("click", () => share(button.dataset.share));
    }
    $("charForm").addEventListener("submit", onCreateCharacter);
    $("setForm").addEventListener("submit", onCreateSet);
    $("passwordOpen").addEventListener("click", openSenha);
    if ($("juniorBtn")) $("juniorBtn").addEventListener("click", onJunior);
    if (passwordNote) $("passwordNote").textContent = passwordNote;
    $("pubCheck").addEventListener("change", onPublic);
    $("exportBtn").addEventListener("click", onExport);
    $("logoutBtn").addEventListener("click", onLogout);
    $("deleteForm").addEventListener("submit", onDelete);
    const union = $("mergeUnion");
    if (union) {
      union.addEventListener("click", () => choose("union"));
      $("mergeDevice").addEventListener("click", () => choose("replace"));
      $("mergeAccount").addEventListener("click", () => choose("theirs"));
    }
  }

  let editingId = "";

  function characterCards(characters) {
    const list = [...characters].sort((a, b) =>
      (b.id === session.mainCharacterId) - (a.id === session.mainCharacterId));
    return list.map((character) => {
      const id = esc(character.id);
      const isMain = character.id === session.mainCharacterId;
      const here = character.id === activeId;
      const level = here ? Number(wk.level) || character.level : character.level;
      const info = [character.className, character.serverName].filter(Boolean).map(esc).join(" · ");
      const editing = editingId === character.id;
      return `<article class="char-card${isMain ? " main" : ""}${here ? " here" : ""}">
        <div class="char-top">
          <label class="char-photo" title="${character.photoUrl ? "Trocar a foto" : "Pôr uma foto"}">
            ${avatar(character, "char-ava")}
            <input type="file" accept="image/png,image/jpeg,image/webp" data-photo="${id}" class="sr-only">
            <span class="char-cam" aria-hidden="true">📷</span>
            <span class="sr-only">${character.photoUrl ? "Trocar a foto de" : "Pôr uma foto em"} ${esc(character.name)}</span>
          </label>
          <div class="char-tx">
            <b>${esc(character.name)}</b>
            <span class="small muted">${info ? info + " · " : ""}nível ${level}</span>
            <span class="char-tags">${isMain ? '<span class="chip c-ok">★ principal</span>' : ""}${here ? '<span class="chip c-wait">neste aparelho</span>' : ""}</span>
          </div>
        </div>
        ${editing ? `<form class="conta-grid" data-edit="${id}">
            <input name="name" required maxlength="40" value="${esc(character.name)}" aria-label="Nome">
            <input name="className" maxlength="40" list="classList" value="${esc(character.className)}" placeholder="Classe" aria-label="Classe">
            <input name="serverName" maxlength="40" value="${esc(character.serverName)}" placeholder="Servidor" aria-label="Servidor">
            <button class="tbtn" type="submit">Salvar</button>
            <button class="tbtn" type="button" data-act="cancel" data-id="${id}">Cancelar</button>
          </form>` : `<div class="conta-row">
            ${here ? "" : `<button class="tbtn" type="button" data-act="use" data-id="${id}">Usar aqui</button>`}
            ${isMain ? "" : `<button class="tbtn" type="button" data-act="main" data-id="${id}">Tornar principal</button>`}
            <button class="tbtn" type="button" data-act="edit" data-id="${id}">Editar</button>
            ${character.photoUrl ? `<button class="tbtn" type="button" data-act="nophoto" data-id="${id}">Tirar foto</button>` : ""}
            <button class="tbtn" type="button" data-act="delete" data-id="${id}">Apagar</button>
          </div>`}
      </article>`;
    }).join("");
  }

  function charMessage(text) {
    const msg = $("charMsg");
    if (msg) msg.textContent = text;
  }

  async function onCharAction(act, id) {
    const character = (session.characters || []).find((item) => item.id === id);
    if (!character) return;
    try {
      if (act === "use") return activate(id);
      if (act === "edit" || act === "cancel") {
        editingId = act === "edit" ? id : "";
        return render();
      }
      if (act === "main") {
        session = await api("POST", "/api/characters/" + id + "/main");
        paintButton();
        return render();
      }
      if (act === "nophoto") {
        const done = await api("DELETE", "/api/characters/" + id + "/photo");
        replaceCharacter(done.character);
        paintButton();
        return render();
      }
      if (act === "delete") {
        if (!confirm(`Apagar ${character.name} e todo o progresso dele? Isso não tem volta.`)) return;
        const wasHere = id === activeId;
        await api("DELETE", "/api/characters/" + id);
        await reloadMe();
        if (wasHere) {
          activeId = "";
          localStorage.removeItem(KEY_CHAR);
          if ((session.characters || []).length) await activate(pickCharacter().id);
        }
        return render();
      }
    } catch (error) {
      charMessage(error.message);
    }
  }

  async function onPhoto(id, input) {
    const file = input.files && input.files[0];
    if (!file) return;
    charMessage("Enviando a foto…");
    try {
      replaceCharacter(await uploadPhoto(id, file));
      paintButton();
      render();
    } catch (error) {
      charMessage(error.message || "Não consegui salvar a foto.");
    }
  }

  async function onEditCharacter(event, form) {
    event.preventDefault();
    const data = new FormData(form);
    try {
      const saved = await api("PATCH", "/api/characters/" + form.dataset.edit, {
        name: data.get("name"),
        className: data.get("className"),
        serverName: data.get("serverName")
      });
      replaceCharacter(saved.character);
      editingId = "";
      paintButton();
      render();
    } catch (error) {
      charMessage(error.message);
    }
  }

  function openConta() {
    const box = $("conta");
    if (!box) return;
    box.classList.add("on");
    box.setAttribute("aria-hidden", "false");
    render();
  }
  function closeConta() {
    closeSenha();
    const box = $("conta");
    if (!box) return;
    box.classList.remove("on");
    box.setAttribute("aria-hidden", "true");
  }
  window.closeConta = closeConta;

  let passwordNote = "";

  function openSenha() {
    const modal = $("senhaModal");
    const form = $("passwordForm");
    const title = $("senhaTitle");
    if (!modal || !form || !session) return;
    const has = !!session.user.hasPassword;
    if (title) title.textContent = has ? "Trocar senha" : "Definir senha";
    form.innerHTML = `${has ? `<input id="passwordCurrent" type="password" required maxlength="200" placeholder="Senha atual" autocomplete="current-password">` : ""}
      <input id="passwordNext" type="password" required minlength="8" maxlength="200" placeholder="Senha nova" autocomplete="new-password">
      <input id="passwordAgain" type="password" required minlength="8" maxlength="200" placeholder="Repita a senha nova" autocomplete="new-password">
      <div class="conta-row">
        <button class="tbtn" type="button" id="senhaClose">Cancelar</button>
        <button class="tbtn" type="submit">${has ? "Trocar senha" : "Definir senha"}</button>
      </div>`;
    $("passwordMsg").textContent = "";
    modal.hidden = false;
    form.onsubmit = onPassword;
    $("senhaClose").addEventListener("click", () => closeSenha());
    modal.onclick = (event) => { if (event.target === modal) closeSenha(); };
    const first = form.querySelector("input");
    if (first) first.focus();
  }

  function closeSenha() {
    const modal = $("senhaModal");
    if (!modal || modal.hidden) return false;
    modal.hidden = true;
    return true;
  }
  window.closeSenha = closeSenha;

  async function onPassword(event) {
    event.preventDefault();
    const msg = $("passwordMsg");
    const next = $("passwordNext").value;
    if (next !== $("passwordAgain").value) {
      msg.textContent = "A senha nova e a repetição não são iguais.";
      return;
    }
    msg.textContent = "Salvando…";
    try {
      session = await api("POST", "/api/me/password", {
        current: $("passwordCurrent") ? $("passwordCurrent").value : "",
        password: next
      });
      passwordNote = "Senha atualizada.";
      closeSenha();
      render();
    } catch (error) {
      msg.textContent = error.message;
    }
  }

  async function sendLink() {
    const msg = $("loginMsg");
    msg.textContent = "Enviando…";
    try {
      const result = await api("POST", "/api/auth/magic-link", { email: $("loginEmail").value });
      msg.textContent = result.message;
      if (result.devLink) {
        msg.innerHTML = `${esc(result.message)} <a href="${esc(result.devLink)}">Abrir o link deste computador</a>`;
      }
    } catch (error) {
      msg.textContent = error.message;
    }
  }

  async function onJunior() {
    const msg = $("juniorMsg");
    if (msg) msg.textContent = "Salvando…";
    try {
      session = await api("POST", "/api/me/editor-junior");
      paintButton();
      render();
    } catch (error) {
      if (msg) msg.textContent = error.message;
    }
  }

  async function onLogin(event) {
    event.preventDefault();
    const password = $("loginPassword").value;
    if (!password) return sendLink();
    const msg = $("loginMsg");
    msg.textContent = "Entrando…";
    try {
      session = await api("POST", "/api/auth/login", { email: $("loginEmail").value, password });
      sets = await api("GET", "/api/sets").then((data) => data.sets || []).catch(() => []);
      await reconcile();
      paintButton();
      render();
    } catch (error) {
      msg.textContent = error.message;
    }
  }

  async function choose(mode) {
    if (!remoteState || !activeId) return;
    if (mode === "theirs") {
      applyState(remoteState);
      remoteState = null;
      render();
      return;
    }
    try {
      const state = await api("PUT", "/api/characters/" + activeId + "/state", {
        mode, baseRevision: remoteState.revision, level: wk.level, marks: localMarks(), notes: localNotes()
      });
      remoteState = null;
      applyState(state);
      render();
    } catch (error) {
      if (error.status === 409 && error.data && error.data.marks) {
        remoteState = error.data;
        syncProblem = "A conta mudou em outro aparelho. Escolha de novo.";
      } else syncProblem = error.message;
      render();
    }
  }

  async function activate(id) {
    if (id === activeId && !remoteState) return;
    try {
      await flush();
      await api("POST", "/api/characters/" + id + "/active");
      const state = await api("GET", "/api/characters/" + id + "/state");
      session.activeCharacterId = id;
      activeId = id;
      remoteState = null;
      applyState(state);
      paintButton();
      render();
    } catch (error) {
      syncProblem = error.message;
      render();
    }
  }

  async function onCreateCharacter(event) {
    event.preventDefault();
    try {
      await flush();
      const created = await api("POST", "/api/characters", {
        name: $("charName").value,
        className: $("charClass").value,
        serverName: $("charServer").value,
        level: $("charLevel").value
      });
      session.characters.push(created.character);
      if (!session.mainCharacterId) session.mainCharacterId = created.character.id;
      session.activeCharacterId = created.character.id;
      activeId = created.character.id;
      const state = await api("GET", "/api/characters/" + activeId + "/state");
      remoteState = null;
      applyState(state);
      paintButton();
      render();
    } catch (error) {
      syncProblem = error.message;
      render();
    }
  }

  async function onCreateSet(event) {
    event.preventDefault();
    try {
      await api("POST", "/api/sets", {
        title: $("setTitle").value,
        visibility: $("setVis").value,
        characterId: activeId || null,
        body: { note: $("setNote").value, slots: [] }
      });
      const listed = await api("GET", "/api/sets");
      sets = listed.sets || [];
      render();
    } catch (error) {
      const msg = $("setMsg");
      if (msg) msg.textContent = error.message;
    }
  }

  async function share(id) {
    try {
      const snap = await api("POST", "/api/sets/" + id + "/snapshots");
      const msg = $("setMsg");
      if (msg) msg.innerHTML = `Link fixo: <a href="${esc(snap.snapshot.url)}">${esc(snap.snapshot.url)}</a>`;
    } catch (error) {
      const msg = $("setMsg");
      if (msg) msg.textContent = error.message;
    }
  }

  async function onPublic() {
    try {
      session = await api("PATCH", "/api/me", { publicProfile: $("pubCheck").checked });
      const listed = await api("GET", "/api/sets");
      sets = listed.sets || [];
      render();
    } catch (error) {
      syncProblem = error.message;
      render();
    }
  }

  async function onExport() {
    const data = await api("GET", "/api/me/export");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "jornada-wakfu.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  async function onLogout() {
    try { await flush(); } catch (e) {}
    await api("POST", "/api/auth/logout");
    session = null;
    sets = [];
    activeId = "";
    remoteState = null;
    localStorage.removeItem(KEY_CHAR);
    paintButton();
    render();
  }

  async function onDelete(event) {
    event.preventDefault();
    try {
      await api("DELETE", "/api/me", { confirm: $("deleteConfirm").value });
      session = null;
      sets = [];
      activeId = "";
      remoteState = null;
      localStorage.removeItem(KEY_CHAR);
      paintButton();
      render();
    } catch (error) {
      syncProblem = error.message;
      render();
    }
  }

  document.addEventListener("input", (event) => {
    const target = event.target;
    if (!target.dataset || !target.dataset.note) return;
    wk.setNote(target.dataset.note, target.value);
  });

  window.addEventListener("pagehide", () => { flush({ keepalive: true }); });

  /* Os botões de conta e as páginas do servidor só aparecem quando há servidor.
     Aberto do arquivo ou de um site estático, o guia fica só com o progresso local. */
  async function serverUp() {
    try {
      const res = await fetch("/api/health", { credentials: "same-origin" });
      if (!res.ok) return false;
      const data = await res.json();
      return !!(data && data.ok);
    } catch (e) {
      return false;
    }
  }

  async function boot() {
    if (!await serverUp()) return;
    document.body.classList.add("srv");
    paintButton();
    try {
      await reloadMe();
    } catch (error) {
      session = null;
      if (error.status !== 401) syncProblem = "Sem conexão: o progresso segue neste navegador.";
      paintButton();
      return;
    }
    try {
      await reconcile();
    } catch (error) {
      syncProblem = error.message || "Não consegui buscar o progresso da conta.";
    }
    paintButton();
    if (location.search.indexOf("entrou=1") >= 0) {
      try { history.replaceState(null, "", location.pathname + location.hash); } catch (e) {}
      openConta();
    }
  }

  const openBtn = $("contaBtn");
  if (openBtn) openBtn.addEventListener("click", openConta);
  const closeBtn = $("contaClose");
  if (closeBtn) closeBtn.addEventListener("click", closeConta);
  boot();
})();
