(function () {
  const $ = (id) => document.getElementById(id);
  function csrf() {
    const match = document.cookie.match(/(?:^|; )wk_csrf=([^;]*)/);
    return match ? decodeURIComponent(match[1]) : "";
  }
  async function api(method, url, body) {
    const headers = {};
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-csrf"] = csrf();
    }
    const res = await fetch(url, { method, credentials: "same-origin", headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Não consegui concluir.");
    return data;
  }
  function esc(value) {
    return String(value ?? "").replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
  }

  const STATUS = { pending: "esperando revisão", approved: "aprovado", rejected: "recusado" };
  const KIND = { class_text: "Texto de classe", dungeon_text: "Texto de dungeon", video: "Vídeo" };
  const FIELDS = {
    summary: "Texto da ficha", position: "Posição", combo: "Combos",
    approach: "Como entrar", boss: "Chefe", bossNote: "O chefe",
    url: "Link", title: "Título", note: "Nota"
  };

  let me = null;

  function canEdit() {
    return me && me.user.role !== "usuario";
  }
  function canReview() {
    return me && (me.user.role === "admin" || me.user.role === "editor_senior");
  }
  function targetName(kind, id) {
    const group = kind === "dungeon_text" ? "dungeon" : "class";
    const option = document.querySelector(`#editTarget option[value="${group}:${CSS.escape(id)}"]`)
      || document.querySelector(`#editTarget option[value$=":${CSS.escape(id)}"]`);
    return option ? option.textContent : id;
  }
  function when(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
  }

  /* Tudo o que a edição traz, do jeito que vai aparecer na ficha. */
  function editContent(edit) {
    const body = edit.body || {};
    const parts = [];
    for (const [field, label] of Object.entries(FIELDS)) {
      const value = body[field];
      if (!value || typeof value !== "string") continue;
      const shown = field === "url" ? `<a href="${esc(value)}" target="_blank" rel="noopener noreferrer">${esc(value)}</a>` : esc(value);
      parts.push(`<div class="field"><span class="muted">${esc(label)}</span><p>${shown}</p></div>`);
    }
    const media = Array.isArray(body.media) ? body.media : [];
    if (media.length) {
      parts.push(`<div class="field"><span class="muted">Imagens e vídeos, na ordem</span><ol class="media-view">${media.map((item) => item.type === "image"
        ? `<li>Imagem: ${esc(item.title)}<a href="${esc(item.url)}" target="_blank" rel="noopener"><img src="${esc(item.url)}" alt="${esc(item.title)}" loading="lazy"></a></li>`
        : `<li>Vídeo: <a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.title || item.url)}</a> <span class="muted">${esc(item.url)}</span></li>`
      ).join("")}</ol></div>`);
    }
    return parts.join("") || `<p class="muted">Sem conteúdo.</p>`;
  }

  function decisionBox(attr, id) {
    return `<div class="decide">
      <input class="review-note" maxlength="300" placeholder="Nota para quem enviou (opcional)">
      <button type="button" ${attr}="${esc(id)}" data-decision="approve">Aprovar</button>
      <button type="button" ${attr}="${esc(id)}" data-decision="reject">Recusar</button>
    </div>`;
  }

  async function draw() {
    const requests = await api("GET", "/api/role-requests");
    const edits = canEdit() ? await api("GET", "/api/edits") : { edits: [] };
    const mine = requests.requests.filter((item) => item.userId === me.user.id);
    const pendingRequests = canReview() ? requests.requests.filter((item) => item.status === "pending" && item.userId !== me.user.id) : [];
    const pendingEdits = canReview() ? edits.edits.filter((item) => item.status === "pending" && item.authorId !== me.user.id) : [];
    const noteOf = (item) => item.reviewNote ? `<br><span class="muted">Nota da revisão: ${esc(item.reviewNote)}</span>` : "";
    const rows = [
      ...mine.map((item) => `<li>Pedido de ${esc(item.roleLabel)}: <b>${esc(STATUS[item.status] || item.status)}</b>${noteOf(item)}</li>`),
      ...edits.edits.filter((item) => item.authorId === me.user.id).map((item) =>
        `<li>${esc(item.title || KIND[item.kind])} · ${esc(targetName(item.kind, item.targetId))}: <b>${esc(STATUS[item.status] || item.status)}</b>${noteOf(item)}</li>`)
    ];
    const review = [
      ...pendingRequests.map((item) => `<article class="review">
        <h4>Pedido de perfil: ${esc(item.roleLabel)}</h4>
        <p class="muted">${esc(item.userName || "Sem nome")}${item.userEmail ? ` · ${esc(item.userEmail)}` : ""} · ${esc(when(item.createdAt))}</p>
        <p>${esc(item.message) || '<span class="muted">Sem mensagem.</span>'}</p>
        ${decisionBox("data-role", item.id)}
      </article>`),
      ...pendingEdits.map((item) => `<article class="review">
        <h4>${esc(item.title || "Sem título")}</h4>
        <p class="muted">${esc(KIND[item.kind] || item.kind)} · ${esc(targetName(item.kind, item.targetId))} · por ${esc(item.authorName || "alguém sem nome")} · ${esc(when(item.createdAt))}</p>
        ${editContent(item)}
        ${decisionBox("data-edit", item.id)}
      </article>`)
    ];
    $("queue").innerHTML = `<h3>Seus envios</h3><ul>${rows.join("") || "<li>Nada ainda.</li>"}</ul>`
      + (canReview() ? `<h3>Para revisar</h3>${review.join("") || "<p>Fila vazia.</p>"}` : "");
    for (const button of $("queue").querySelectorAll("button[data-decision]")) {
      button.addEventListener("click", () => decide(button));
    }
  }

  async function decide(button) {
    const decision = button.dataset.decision;
    const box = button.closest(".review");
    const note = box ? box.querySelector(".review-note").value.trim() : "";
    for (const other of box ? box.querySelectorAll("button") : []) other.disabled = true;
    try {
      if (button.dataset.role) await api("POST", "/api/role-requests/" + button.dataset.role + "/review", { decision, note });
      if (button.dataset.edit) await api("POST", "/api/edits/" + button.dataset.edit + "/review", { decision, note });
      await draw();
    } catch (error) {
      for (const other of box ? box.querySelectorAll("button") : []) other.disabled = false;
      $("queue").insertAdjacentHTML("afterbegin", `<p>${esc(error.message)}</p>`);
    }
  }

  /* Diminui a imagem antes de subir: lado maior até 1600 px, em WebP (ou JPEG, se o navegador não fizer WebP). */
  async function shrinkImage(file) {
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch (e) { throw new Error("Não consegui ler essa imagem. Use PNG, JPEG ou WebP."); }
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    const blob = (t, q) => new Promise((resolve) => canvas.toBlob(resolve, t, q));
    let out = await blob("image/webp", 0.85);
    if (!out || out.type !== "image/webp") out = await blob("image/jpeg", 0.85);
    if (!out) throw new Error("Não consegui ler essa imagem.");
    return out;
  }

  async function uploadImage(file) {
    const blob = await shrinkImage(file);
    const res = await fetch("/api/uploads", {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": blob.type, "x-csrf": csrf() },
      body: blob
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Não consegui enviar a imagem.");
    return data.url;
  }

  async function boot() {
    try {
      me = await api("GET", "/api/me");
    } catch (error) {
      $("who").innerHTML = `Entre na <a href="/">jornada</a> para pedir um perfil ou guardar o seu progresso.`;
      return;
    }
    $("who").textContent = `${me.user.displayName} · ${me.user.roleLabel}. O usuário guarda missões, nível e builds na jornada.`;
    $("requestCard").hidden = false;
    if (canEdit()) $("editCard").hidden = false;
    $("requestForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await api("POST", "/api/role-requests", { role: $("requestRole").value, message: $("requestMessage").value });
        $("requestMsg").textContent = "Pedido enviado. Admin ou editor sênior, conforme o perfil, revisa.";
        await draw();
      } catch (error) { $("requestMsg").textContent = error.message; }
    });
    const mediaList = $("mediaList");
    function mediaRow(type) {
      const row = document.createElement("div");
      row.className = "media-row";
      row.dataset.type = type;
      const source = type === "image"
        ? `<label class="pick"><input class="media-file" type="file" accept="image/png,image/jpeg,image/webp"><span>Escolher imagem</span></label>
           <img class="media-thumb" alt="" hidden><span class="media-state muted"></span>`
        : `<input class="media-url" type="url" placeholder="https://www.youtube.com/… ou Twitch" style="min-width:180px">`;
      row.innerHTML = `<b>${type === "image" ? "Imagem" : "Vídeo"}</b>
        ${source}
        <input class="media-title" maxlength="80" placeholder="Legenda">
        <button type="button" data-move="up">Subir</button>
        <button type="button" data-move="down">Descer</button>
        <button type="button" data-remove>Tirar</button>`;
      row.querySelector("[data-remove]").addEventListener("click", () => row.remove());
      row.querySelector("[data-move='up']").addEventListener("click", () => {
        const prev = row.previousElementSibling;
        if (prev) mediaList.insertBefore(row, prev);
      });
      row.querySelector("[data-move='down']").addEventListener("click", () => {
        const next = row.nextElementSibling;
        if (next) mediaList.insertBefore(next, row);
      });
      const file = row.querySelector(".media-file");
      if (file) {
        file.addEventListener("change", async () => {
          const picked = file.files && file.files[0];
          if (!picked) return;
          const state = row.querySelector(".media-state");
          const thumb = row.querySelector(".media-thumb");
          delete row.dataset.url;
          row.dataset.busy = "1";
          state.textContent = "Enviando…";
          try {
            const url = await uploadImage(picked);
            row.dataset.url = url;
            thumb.src = url;
            thumb.hidden = false;
            state.textContent = "";
          } catch (error) {
            state.textContent = error.message;
          } finally {
            delete row.dataset.busy;
            file.value = "";
          }
        });
      }
      mediaList.append(row);
      if (file) file.click();
    }
    $("addImage").addEventListener("click", () => mediaRow("image"));
    $("addVideo").addEventListener("click", () => mediaRow("video"));
    $("editForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const rowsNow = [...mediaList.querySelectorAll(".media-row")];
      if (rowsNow.some((row) => row.dataset.busy)) {
        $("editMsg").textContent = "Espere as imagens terminarem de subir.";
        return;
      }
      const [group, targetId] = $("editTarget").value.split(":");
      const text = $("editSummary").value.trim();
      const kind = group === "class" ? "class_text" : "dungeon_text";
      const media = rowsNow.map((row) => ({
        type: row.dataset.type,
        url: row.dataset.type === "image" ? row.dataset.url || "" : row.querySelector(".media-url").value.trim(),
        title: row.querySelector(".media-title").value.trim()
      })).filter((item) => item.url);
      const body = group === "class"
        ? { summary: text, position: "", combo: "", media }
        : { bossNote: text, approach: "", boss: "", media };
      try {
        const saved = await api("POST", "/api/edits", { kind, targetId, title: $("editTitle").value, body });
        $("editMsg").textContent = saved.status === "approved" ? "Publicado." : "Foi para a fila. Editor sênior ou admin aprova.";
        mediaList.replaceChildren();
        await draw();
      } catch (error) { $("editMsg").textContent = error.message; }
    });
    await draw();
  }
  boot();
})();
