import path from "node:path";
import { fileURLToPath } from "node:url";
import { devMagicLinkAllowed, loadEnv } from "./env.js";
import { ensureAdmin, openDatabase } from "./db.js";
import { createApp } from "./http.js";
import { hashPassword } from "./password.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(path.join(root, ".env"));

const db = await openDatabase(process.env.DATABASE_URL);
const adminEmail = String(process.env.ADMIN_EMAILS || "").split(",").map((item) => item.trim()).find(Boolean);
if (adminEmail && process.env.ADMIN_PASSWORD) {
  const displayName = adminEmail.split("@")[0].replace(/[^\p{L}\p{N} .-]/gu, "").trim().slice(0, 40) || "Admin";
  await ensureAdmin(db, {
    email: adminEmail,
    passwordHash: hashPassword(process.env.ADMIN_PASSWORD),
    displayName
  });
}
const app = createApp({
  db,
  root,
  devMagicLink: devMagicLinkAllowed()
});
if (process.env.DEV_MAGIC_LINK === "1" && process.env.NODE_ENV === "production") {
  console.warn("DEV_MAGIC_LINK=1 foi ignorado: em produção o link de entrada só vai por e-mail.");
}
const port = Number(process.env.PORT || 4173);
app.listen(port, "127.0.0.1", () => {
  console.log(`Jornada no Wakfu em http://127.0.0.1:${port}`);
});
