import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { catalogFromHtml } from "../server/extract-catalog.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("o catálogo sai do HTML com ids estáveis", () => {
  const html = fs.readFileSync(path.join(root, "wakfu-jornada.html"), "utf8");
  const catalog = catalogFromHtml(html);
  assert.ok(catalog.quests.some((quest) => quest.id === "rii"));
  assert.ok(catalog.emotes.some((emote) => emote.id.startsWith("em-")));
  assert.ok(catalog.passives.some((passive) => passive.id.startsWith("bel-")));
  assert.ok(catalog.items["2869"] || Object.keys(catalog.items).length > 10);
  assert.ok(catalog.rewards.rii);
  assert.equal(new Set(catalog.ids).size, catalog.ids.length);
});
