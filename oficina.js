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

  let me = null;

  function canEdit() {
    return me && me.user.role !== "usuario";
  }
  function canReview() {
    return me && (me.user.role === "admin" || me.user.role === "editor_senior");
  }

  async function draw() {
    const requests = await api("GET", "/api/role-requests");
    const edits = canEdit() ? await api("GET", "/api/edits") : { edits: [] };
    const mine = requests.requests.filter((item) => item.userId === me.user.id);
    const pendingRequests = canReview() ? requests.requests.filter((item) => item.status === "pending" && item.userId !== me.user.id) : [];
    const pendingEdits = canReview() ? edits.edits.filter((item) => item.status === "pending" && item.authorId !== me.user.id) : [];
    const rows = [
      ...mine.map((item) => `<li>Pedido de ${esc(item.roleLabel)}: <b>${esc(item.status)}</b></li>`),
      ...edits.edits.filter((item) => item.authorId === me.user.id).map((item) => `<li>${esc(item.title)} (${esc(item.kind)}): <b>${esc(item.status)}</b></li>`)
    ];
    const review = [
      ...pendingRequests.map((item) => `<li>Perfil ${esc(item.roleLabel)} — ${esc(item.message)}
        <button type="button" data-role="${esc(item.id)}" data-decision="approve">Aprovar</button>
        <button type="button" data-role="${esc(item.id)}" data-decision="reject">Recusar</button></li>`),
      ...pendingEdits.map((item) => `<li>${esc(item.title)} · ${esc(item.kind)}
        <button type="button" data-edit="${esc(item.id)}" data-decision="approve">Aprovar</button>
        <button type="button" data-edit="${esc(item.id)}" data-decision="reject">Recusar</button></li>`)
    ];
    $("queue").innerHTML = `<h3>Seus envios</h3><ul>${rows.join("") || "<li>Nada ainda.</li>"}</ul>`
      + (canReview() ? `<h3>Para revisar</h3><ul>${review.join("") || "<li>Fila vazia.</li>"}</ul>` : "");
    for (const button of $("queue").querySelectorAll("button")) {
      button.addEventListener("click", () => decide(button));
    }
  }

  async function decide(button) {
    const decision = button.dataset.decision;
    try {
      if (button.dataset.role) await api("POST", "/api/role-requests/" + button.dataset.role + "/review", { decision });
      if (button.dataset.edit) await api("POST", "/api/edits/" + button.dataset.edit + "/review", { decision });
      await draw();
    } catch (error) {
      $("queue").insertAdjacentHTML("afterbegin", `<p>${esc(error.message)}</p>`);
    }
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
      const label = type === "image" ? "Imagem" : "Vídeo";
      const hint = type === "image" ? "https://… da imagem" : "https://www.youtube.com/… ou Twitch";
      row.innerHTML = `<b>${label}</b>
        <input class="media-url" type="url" placeholder="${hint}" style="min-width:180px">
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
      mediaList.append(row);
    }
    $("addImage").addEventListener("click", () => mediaRow("image"));
    $("addVideo").addEventListener("click", () => mediaRow("video"));
    $("editForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const [group, targetId] = $("editTarget").value.split(":");
      const text = $("editSummary").value.trim();
      const kind = group === "class" ? "class_text" : "dungeon_text";
      const media = [...mediaList.querySelectorAll(".media-row")].map((row) => ({
        type: row.dataset.type,
        url: row.querySelector(".media-url").value.trim(),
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
