import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sliceBetween(html, startMark, endMark) {
  const start = html.indexOf(startMark);
  const end = html.indexOf(endMark);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`Não achei ${startMark} … ${endMark} em wakfu-jornada.html`);
  }
  return html.slice(start, end);
}

export function catalogFromHtml(html) {
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(sliceBetween(html, "const GL = {", "const emColor") + "\nthis.GL=GL; this.Q=Q; this.RW=RW; this.ITENS=ITENS; this.EMOTES=EMOTES;", sandbox, { filename: "catalog-guia.js" });
  vm.runInContext(sliceBetween(html, "const BEL = [", "const BEL_LV") + "\nthis.BEL=BEL;", sandbox, { filename: "catalog-bele.js" });
  const quests = sandbox.Q.map((quest) => ({
    id: quest.id,
    t: quest.t,
    lv: quest.lv,
    to: quest.to ?? null,
    seq: !!quest.seq,
    u: !!quest.u,
    s: quest.s || "",
    pt: quest.pt,
    fr: quest.fr
  }));
  const emotes = sandbox.EMOTES.map((emote) => ({
    id: "em-" + emote.k,
    k: emote.k,
    n: emote.n,
    from: emote.from
  }));
  const passives = [];
  const levels = [65, 125, 185];
  for (const lineage of sandbox.BEL) {
    lineage.q.forEach((quest, index) => {
      passives.push({
        id: `bel-${lineage.k}-${index + 1}`,
        lineage: lineage.k,
        name: lineage.nome,
        passive: quest.p,
        zone: quest.z,
        level: levels[index] || null
      });
    });
  }
  const items = {};
  for (const [id, item] of Object.entries(sandbox.ITENS)) {
    items[id] = {
      pt: item.pt || "",
      fr: item.fr || "",
      lv: item.lv ?? null,
      rar: item.rar || "",
      cat: item.cat || "",
      tipo: item.tipo || "",
      nota: item.nota || "",
      stats: item.stats || []
    };
  }
  const ids = [
    ...quests.map((quest) => quest.id),
    ...emotes.map((emote) => emote.id),
    ...passives.map((passive) => passive.id)
  ];
  if (new Set(ids).size !== ids.length) throw new Error("Há id de progresso repetido no guia");
  if (!ids.includes("rii")) throw new Error("O catálogo saiu sem a quest rii");
  return {
    version: "1.94",
    quests,
    emotes,
    passives,
    items,
    rewards: sandbox.RW,
    ids
  };
}

export function writeCatalog(html = fs.readFileSync(path.join(root, "wakfu-jornada.html"), "utf8")) {
  const catalog = catalogFromHtml(html);
  const file = path.join(root, "data", "catalog.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(catalog));
  return { file, counts: { quests: catalog.quests.length, emotes: catalog.emotes.length, passives: catalog.passives.length, items: Object.keys(catalog.items).length } };
}

const ranDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (ranDirect) {
  const result = writeCatalog();
  console.log(`catálogo em ${result.file}`, result.counts);
}
