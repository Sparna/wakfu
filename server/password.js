import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function hashPassword(password) {
  const salt = randomBytes(16).toString("base64url");
  const key = scryptSync(String(password), salt, 32).toString("base64url");
  return `scrypt$${salt}$${key}`;
}

export function checkPassword(password, stored) {
  if (!stored || !String(stored).startsWith("scrypt$")) return false;
  const parts = String(stored).split("$");
  if (parts.length !== 3) return false;
  const next = scryptSync(String(password), parts[1], 32);
  const prev = Buffer.from(parts[2], "base64url");
  if (next.length !== prev.length) return false;
  return timingSafeEqual(next, prev);
}
