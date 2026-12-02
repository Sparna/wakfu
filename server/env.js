import fs from "node:fs";

export function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const cut = text.indexOf("=");
    if (cut < 1) continue;
    const key = text.slice(0, cut).trim();
    let value = text.slice(cut + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/** O link de entrada só aparece na resposta (e na tela) se DEV_MAGIC_LINK=1, e nunca em produção. */
export function devMagicLinkAllowed(env = process.env) {
  return env.DEV_MAGIC_LINK === "1" && env.NODE_ENV !== "production";
}
