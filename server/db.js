import crypto from "node:crypto";
import pg from "pg";
import { clampLevel, isStale, maxLevel, mergeMarks, mergeNotes, unionChecked } from "./sync.js";

const { Pool, Client } = pg;
const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    public_profile INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL DEFAULT 'usuario',
    password_hash TEXT,
    active_character_id TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS magic_links (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS characters (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    class_name TEXT NOT NULL DEFAULT '',
    server_name TEXT NOT NULL DEFAULT '',
    level INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS marks (
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    mark_id TEXT NOT NULL,
    done INTEGER NOT NULL,
    marked_at TEXT NOT NULL,
    PRIMARY KEY (character_id, mark_id)
  )`,
  `CREATE TABLE IF NOT EXISTS notes (
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    quest_id TEXT NOT NULL,
    body TEXT NOT NULL,
    noted_at TEXT NOT NULL,
    PRIMARY KEY (character_id, quest_id)
  )`,
  `CREATE TABLE IF NOT EXISTS sets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    character_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private',
    catalog_version TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    body TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS set_snapshots (
    id TEXT PRIMARY KEY,
    set_id TEXT NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    catalog_version TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS role_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    requested_role TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reviewer_id TEXT,
    review_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    reviewed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    type TEXT NOT NULL,
    bytes BYTEA NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS edits (
    id TEXT PRIMARY KEY,
    author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reviewer_id TEXT,
    review_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    reviewed_at TEXT
  )`
];

/* Colunas novas em bancos que já existem. Cada linha precisa poder rodar de novo sem erro. */
const MIGRATIONS = [
  "ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'login'",
  "ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS password_hash TEXT",
  "ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS display_name TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS main_character_id TEXT",
  "ALTER TABLE characters ADD COLUMN IF NOT EXISTS photo BYTEA",
  "ALTER TABLE characters ADD COLUMN IF NOT EXISTS photo_type TEXT",
  "ALTER TABLE characters ADD COLUMN IF NOT EXISTS photo_at TEXT"
];

/* As consultas de personagem não trazem a foto: ela sai só pela rota da foto. */
const CHAR_COLS = "id, user_id, name, class_name, server_name, level, revision, updated_at, created_at, photo_type, photo_at";

function toPg(text) {
  let n = 0;
  return text.replace(/\?/g, () => `$${++n}`);
}

function nowIso() {
  return new Date().toISOString();
}

async function one(db, text, params = []) {
  const result = await db.query(toPg(text), params);
  return result.rows[0] || null;
}

async function many(db, text, params = []) {
  const result = await db.query(toPg(text), params);
  return result.rows;
}

async function run(db, text, params = []) {
  await db.query(toPg(text), params);
}

export async function openDatabase(connectionString, options = {}) {
  if (!connectionString) throw new Error("Defina DATABASE_URL com a conexão do Postgres.");
  const schema = options.schema || "public";
  if (!SCHEMA_NAME.test(schema)) throw new Error("Nome de schema inválido.");
  if (schema !== "public") {
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    } finally {
      await admin.end();
    }
  }
  const pool = new Pool({
    connectionString,
    max: options.max || 8,
    options: `-c search_path=${schema}`
  });
  const db = {
    async query(text, params) {
      return pool.query(text, params);
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx = { query: (text, params) => client.query(text, params) };
        const result = await fn(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* a transação já foi desfeita */ }
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
      if (schema !== "public") {
        const admin = new Client({ connectionString });
        await admin.connect();
        try {
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          await admin.end();
        }
      }
    }
  };
  for (const statement of TABLES) await db.query(statement);
  for (const statement of MIGRATIONS) await db.query(statement);
  return db;
}

/** purpose "login" entra numa conta (e cria, se não existir); "register" cria a conta com a senha do cadastro. */
export async function createMagicLink(db, email, tokenHash, expiresAt, extra = {}) {
  await run(db, `INSERT INTO magic_links (token_hash, email, expires_at, created_at, purpose, password_hash, display_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [tokenHash, email, expiresAt, nowIso(), extra.purpose || "login", extra.passwordHash || null, extra.displayName || null]);
}

/** Marca o link como usado e devolve os dados dele, numa consulta só: o mesmo link nunca vale duas vezes. */
export async function takeMagicLink(db, tokenHash) {
  const ts = nowIso();
  return one(db, `UPDATE magic_links SET used_at = ?
    WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
    RETURNING email, purpose, password_hash, display_name`, [ts, tokenHash, ts]);
}

export async function findUserByEmail(db, email) {
  return one(db, "SELECT * FROM users WHERE email = ?", [String(email).toLowerCase()]);
}

/** Só chame depois que a pessoa provou ser dona do e-mail (link de entrada ou de confirmação do cadastro).
    Por isso um e-mail de ADMIN_EMAILS pode entrar como admin aqui. Nenhuma outra regra dá admin. */
export async function createUser(db, user) {
  const listed = String(process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map((item) => item.trim()).filter(Boolean);
  const email = String(user.email).toLowerCase();
  const role = listed.includes(email) ? "admin" : "usuario";
  await run(db, `INSERT INTO users (id, email, display_name, public_profile, role, password_hash, created_at)
    VALUES (?, ?, ?, 0, ?, ?, ?)`,
    [user.id, email, user.displayName, role, user.passwordHash || null, nowIso()]);
  return getUser(db, user.id);
}

export async function ensureAdmin(db, account) {
  const email = String(account.email || "").trim().toLowerCase();
  if (!email || !account.passwordHash) return null;
  const existing = await findUserByEmail(db, email);
  if (!existing) {
    await run(db, `INSERT INTO users (id, email, display_name, public_profile, role, password_hash, created_at)
      VALUES (?, ?, ?, 0, 'admin', ?, ?)`,
      [crypto.randomUUID(), email, account.displayName || email.split("@")[0].slice(0, 40), account.passwordHash, nowIso()]);
  } else if (!existing.password_hash) {
    await run(db, "UPDATE users SET role = 'admin', password_hash = ? WHERE id = ?", [account.passwordHash, existing.id]);
  } else {
    await run(db, "UPDATE users SET role = 'admin' WHERE id = ?", [existing.id]);
  }
  return findUserByEmail(db, email);
}

export async function setPassword(db, userId, passwordHash) {
  await run(db, "UPDATE users SET password_hash = ? WHERE id = ?", [passwordHash, userId]);
  return getUser(db, userId);
}

export async function countAdmins(db) {
  const row = await one(db, "SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin'");
  return row.n;
}

export async function setRole(db, userId, role) {
  await run(db, "UPDATE users SET role = ? WHERE id = ?", [role, userId]);
  return getUser(db, userId);
}

export async function getUser(db, id) {
  return one(db, "SELECT * FROM users WHERE id = ?", [id]);
}

export async function updateUser(db, id, fields) {
  const current = await getUser(db, id);
  if (!current) return null;
  const name = fields.displayName != null ? String(fields.displayName).slice(0, 40) : current.display_name;
  const pub = fields.publicProfile != null ? (fields.publicProfile ? 1 : 0) : current.public_profile;
  await run(db, "UPDATE users SET display_name = ?, public_profile = ? WHERE id = ?", [name, pub, id]);
  return getUser(db, id);
}

export async function createSession(db, userId, tokenHash, expiresAt) {
  await run(db, "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    [tokenHash, userId, expiresAt, nowIso()]);
}

export async function userBySession(db, tokenHash) {
  const row = await one(db, `
    SELECT u.*, s.expires_at AS session_expires
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `, [tokenHash]);
  if (!row) return null;
  if (row.session_expires <= nowIso()) {
    await run(db, "DELETE FROM sessions WHERE token_hash = ?", [tokenHash]);
    return null;
  }
  return row;
}

export async function deleteSession(db, tokenHash) {
  await run(db, "DELETE FROM sessions WHERE token_hash = ?", [tokenHash]);
}

export async function deleteUser(db, userId) {
  await run(db, "DELETE FROM users WHERE id = ?", [userId]);
}

export async function listCharacters(db, userId) {
  return many(db, `SELECT ${CHAR_COLS} FROM characters WHERE user_id = ? ORDER BY created_at`, [userId]);
}

export async function countCharacters(db, userId) {
  const row = await one(db, "SELECT COUNT(*)::int AS n FROM characters WHERE user_id = ?", [userId]);
  return row.n;
}

export async function getCharacter(db, id) {
  return one(db, `SELECT ${CHAR_COLS} FROM characters WHERE id = ?`, [id]);
}

export async function createCharacter(db, row) {
  const ts = nowIso();
  await run(db, `INSERT INTO characters
    (id, user_id, name, class_name, server_name, level, revision, updated_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [row.id, row.userId, row.name, row.className, row.serverName, clampLevel(row.level), ts, ts]);
  const owner = await getUser(db, row.userId);
  if (owner && !owner.active_character_id) {
    await run(db, "UPDATE users SET active_character_id = ? WHERE id = ?", [row.id, row.userId]);
  }
  if (owner && !owner.main_character_id) {
    await run(db, "UPDATE users SET main_character_id = ? WHERE id = ?", [row.id, row.userId]);
  }
  return getCharacter(db, row.id);
}

export async function updateCharacter(db, id, fields) {
  const current = await getCharacter(db, id);
  if (!current) return null;
  await run(db, "UPDATE characters SET name = ?, class_name = ?, server_name = ?, level = ?, updated_at = ? WHERE id = ?", [
    fields.name != null ? String(fields.name).slice(0, 40) : current.name,
    fields.className != null ? String(fields.className).slice(0, 40) : current.class_name,
    fields.serverName != null ? String(fields.serverName).slice(0, 40) : current.server_name,
    fields.level != null ? clampLevel(fields.level) : current.level,
    nowIso(),
    id
  ]);
  return getCharacter(db, id);
}

export async function deleteCharacter(db, id, userId) {
  await run(db, "DELETE FROM characters WHERE id = ?", [id]);
  const user = await getUser(db, userId);
  if (!user) return;
  const first = (await listCharacters(db, userId))[0];
  const main = user.main_character_id === id ? (first ? first.id : null) : user.main_character_id;
  if (user.main_character_id === id) {
    await run(db, "UPDATE users SET main_character_id = ? WHERE id = ?", [main, userId]);
  }
  if (user.active_character_id === id) {
    await run(db, "UPDATE users SET active_character_id = ? WHERE id = ?", [main || (first ? first.id : null), userId]);
  }
}

export async function setMainCharacter(db, userId, characterId) {
  await run(db, "UPDATE users SET main_character_id = ? WHERE id = ?", [characterId, userId]);
}

export async function setCharacterPhoto(db, id, bytes, type) {
  await run(db, "UPDATE characters SET photo = ?, photo_type = ?, photo_at = ? WHERE id = ?", [bytes, type, nowIso(), id]);
  return getCharacter(db, id);
}

export async function clearCharacterPhoto(db, id) {
  await run(db, "UPDATE characters SET photo = NULL, photo_type = NULL, photo_at = NULL WHERE id = ?", [id]);
  return getCharacter(db, id);
}

export async function getCharacterPhoto(db, id) {
  return one(db, `SELECT c.photo, c.photo_type, c.user_id, u.public_profile
    FROM characters c JOIN users u ON u.id = c.user_id
    WHERE c.id = ? AND c.photo IS NOT NULL`, [id]);
}

export async function setActiveCharacter(db, userId, characterId) {
  await run(db, "UPDATE users SET active_character_id = ? WHERE id = ?", [characterId, userId]);
}

async function readMarks(db, characterId) {
  const rows = await many(db, "SELECT mark_id AS id, done, marked_at AS at FROM marks WHERE character_id = ?", [characterId]);
  return rows.map((row) => ({ id: row.id, done: !!row.done, at: row.at }));
}

async function readNotes(db, characterId) {
  return many(db, "SELECT quest_id AS id, body, noted_at AS at FROM notes WHERE character_id = ?", [characterId]);
}

/* Grava várias linhas numa consulta só. rows: arrays na ordem das colunas. */
async function upsertRows(db, table, cols, key, rows) {
  const sets = cols.filter((col) => !key.includes(col)).map((col) => `${col} = EXCLUDED.${col}`).join(", ");
  for (let start = 0; start < rows.length; start += 1000) {
    const params = [];
    const values = rows.slice(start, start + 1000).map((row) => `(${row.map((value) => { params.push(value); return "?"; }).join(", ")})`);
    await run(db, `INSERT INTO ${table} (${cols.join(", ")}) VALUES ${values.join(", ")}
      ON CONFLICT (${key.join(", ")}) DO UPDATE SET ${sets}`, params);
  }
}

function idsOf(list) {
  return [...new Set(list.filter((item) => item && item.id).map((item) => String(item.id)))];
}

async function marksFor(db, characterId, ids) {
  if (!ids.length) return [];
  const rows = await many(db, "SELECT mark_id AS id, done, marked_at AS at FROM marks WHERE character_id = ? AND mark_id = ANY(?)", [characterId, ids]);
  return rows.map((row) => ({ id: row.id, done: !!row.done, at: row.at }));
}

async function notesFor(db, characterId, ids) {
  if (!ids.length) return [];
  return many(db, "SELECT quest_id AS id, body, noted_at AS at FROM notes WHERE character_id = ? AND quest_id = ANY(?)", [characterId, ids]);
}

export async function readState(db, character) {
  return {
    revision: character.revision,
    level: character.level,
    updatedAt: character.updated_at,
    marks: await readMarks(db, character.id),
    notes: await readNotes(db, character.id)
  };
}

/* Grava só o que chegou. A linha do personagem fica travada até o fim, então dois aparelhos
   salvando juntos entram um depois do outro e nenhum apaga o que o outro gravou.
   patch: a marca mais nova ganha. union: só acrescenta feitas. replace: troca tudo, se a revisão bater. */
export async function saveProgress(db, character, body) {
  const mode = body.mode || "patch";
  const incomingMarks = body.marks || [];
  const incomingNotes = body.notes || [];
  const ts = nowIso();
  const conflict = await db.tx(async (tx) => {
    const locked = await one(tx, "SELECT revision, level FROM characters WHERE id = ? FOR UPDATE", [character.id]);
    if (mode === "replace" && isStale(body.baseRevision, locked.revision)) return true;
    let level = locked.level;
    if (mode === "replace") {
      await run(tx, "DELETE FROM marks WHERE character_id = ?", [character.id]);
      await run(tx, "DELETE FROM notes WHERE character_id = ?", [character.id]);
      await upsertRows(tx, "marks", ["character_id", "mark_id", "done", "marked_at"], ["character_id", "mark_id"],
        mergeMarks([], incomingMarks).map((mark) => [character.id, mark.id, mark.done ? 1 : 0, mark.at || ts]));
      await upsertRows(tx, "notes", ["character_id", "quest_id", "body", "noted_at"], ["character_id", "quest_id"],
        mergeNotes([], incomingNotes).map((note) => [character.id, note.id, note.body, note.at || ts]));
      level = clampLevel(body.level);
    } else {
      const markIds = idsOf(incomingMarks);
      const current = await marksFor(tx, character.id, markIds);
      let marks;
      if (mode === "union") {
        const incomingDone = {};
        for (const mark of incomingMarks) if (mark.done) incomingDone[mark.id] = true;
        const before = new Map(current.map((mark) => [mark.id, mark.done]));
        marks = unionChecked(current, incomingDone, ts).filter((mark) => mark.done && !before.get(mark.id));
        level = maxLevel(locked.level, body.level);
      } else {
        marks = mergeMarks(current, incomingMarks);
        if (body.level != null) level = clampLevel(body.level);
      }
      await upsertRows(tx, "marks", ["character_id", "mark_id", "done", "marked_at"], ["character_id", "mark_id"],
        marks.map((mark) => [character.id, mark.id, mark.done ? 1 : 0, mark.at || ts]));

      const noteIds = idsOf(incomingNotes);
      const currentNotes = await notesFor(tx, character.id, noteIds);
      const kept = mergeNotes(currentNotes, incomingNotes);
      const keptIds = new Set(kept.map((note) => note.id));
      const gone = noteIds.filter((id) => !keptIds.has(id));
      if (gone.length) await run(tx, "DELETE FROM notes WHERE character_id = ? AND quest_id = ANY(?)", [character.id, gone]);
      await upsertRows(tx, "notes", ["character_id", "quest_id", "body", "noted_at"], ["character_id", "quest_id"],
        kept.map((note) => [character.id, note.id, note.body, note.at || ts]));
    }
    await run(tx, "UPDATE characters SET level = ?, revision = revision + 1, updated_at = ? WHERE id = ?", [level, ts, character.id]);
    return false;
  });
  const fresh = await getCharacter(db, character.id);
  return { conflict, state: await readState(db, fresh) };
}

export async function listSets(db, userId) {
  return many(db, "SELECT * FROM sets WHERE user_id = ? ORDER BY updated_at DESC", [userId]);
}

export async function countSets(db, userId) {
  const row = await one(db, "SELECT COUNT(*)::int AS n FROM sets WHERE user_id = ?", [userId]);
  return row.n;
}

export async function getSet(db, id) {
  return one(db, "SELECT * FROM sets WHERE id = ?", [id]);
}

export async function createSet(db, row) {
  const ts = nowIso();
  await run(db, `INSERT INTO sets
    (id, user_id, character_id, title, visibility, catalog_version, revision, body, updated_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [row.id, row.userId, row.characterId, row.title, row.visibility, row.catalogVersion, row.body, ts, ts]);
  return getSet(db, row.id);
}

export async function updateSet(db, id, fields) {
  const current = await getSet(db, id);
  if (!current) return null;
  await run(db, "UPDATE sets SET title = ?, visibility = ?, character_id = ?, body = ?, revision = revision + 1, updated_at = ? WHERE id = ?", [
    fields.title != null ? fields.title : current.title,
    fields.visibility != null ? fields.visibility : current.visibility,
    fields.characterId !== undefined ? fields.characterId : current.character_id,
    fields.body != null ? fields.body : current.body,
    nowIso(),
    id
  ]);
  return getSet(db, id);
}

export async function deleteSet(db, id) {
  await run(db, "DELETE FROM sets WHERE id = ?", [id]);
}

export async function createSnapshot(db, row) {
  await run(db, `INSERT INTO set_snapshots
    (id, set_id, user_id, revision, title, body, catalog_version, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.setId, row.userId, row.revision, row.title, row.body, row.catalogVersion, nowIso()]);
  return getSnapshot(db, row.id);
}

export async function getSnapshot(db, id) {
  return one(db, "SELECT * FROM set_snapshots WHERE id = ?", [id]);
}

export async function publicSets(db, userId) {
  return many(db, "SELECT id, title, catalog_version, updated_at FROM sets WHERE user_id = ? AND visibility = 'public' ORDER BY updated_at DESC", [userId]);
}

export async function exportUser(db, userId) {
  const user = await getUser(db, userId);
  const characters = [];
  for (const character of await listCharacters(db, userId)) {
    characters.push({
      ...publicCharacter(character),
      revision: character.revision,
      marks: await readMarks(db, character.id),
      notes: await readNotes(db, character.id)
    });
  }
  const sets = (await listSets(db, userId)).map(publicSet);
  return {
    exportedAt: nowIso(),
    user: { id: user.id, email: user.email, displayName: user.display_name, publicProfile: !!user.public_profile, role: user.role || "usuario" },
    characters,
    sets
  };
}

export function photoUrl(row) {
  return row.photo_at ? `/api/characters/${row.id}/photo?v=${encodeURIComponent(row.photo_at)}` : null;
}

export function publicCharacter(row) {
  return {
    id: row.id,
    name: row.name,
    className: row.class_name,
    serverName: row.server_name,
    level: row.level,
    revision: row.revision,
    updatedAt: row.updated_at,
    photoUrl: photoUrl(row)
  };
}

export function publicSet(row) {
  return {
    id: row.id,
    characterId: row.character_id,
    title: row.title,
    visibility: row.visibility,
    catalogVersion: row.catalog_version,
    revision: row.revision,
    body: JSON.parse(row.body),
    updatedAt: row.updated_at
  };
}

export async function pendingRoleRequest(db, userId) {
  return one(db, "SELECT * FROM role_requests WHERE user_id = ? AND status = 'pending'", [userId]);
}

export async function createRoleRequest(db, row) {
  await run(db, `INSERT INTO role_requests (id, user_id, requested_role, message, status, created_at)
    VALUES (?, ?, ?, ?, 'pending', ?)`,
    [row.id, row.userId, row.role, row.message, nowIso()]);
  return one(db, "SELECT * FROM role_requests WHERE id = ?", [row.id]);
}

export async function listRoleRequests(db, user) {
  const base = `SELECT r.*, u.display_name AS user_name, u.email AS user_email
    FROM role_requests r LEFT JOIN users u ON u.id = r.user_id`;
  if (user.role === "admin" || user.role === "editor_senior") {
    return many(db, `${base} ORDER BY r.created_at DESC`);
  }
  return many(db, `${base} WHERE r.user_id = ? ORDER BY r.created_at DESC`, [user.id]);
}

export async function getRoleRequest(db, id) {
  return one(db, "SELECT * FROM role_requests WHERE id = ?", [id]);
}

export async function reviewRoleRequest(db, request, reviewerId, status, note) {
  const ts = nowIso();
  await db.tx(async (tx) => {
    await run(tx, "UPDATE role_requests SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ? WHERE id = ?",
      [status, reviewerId, note, ts, request.id]);
    if (status === "approved") {
      await run(tx, "UPDATE users SET role = ? WHERE id = ?", [request.requested_role, request.user_id]);
    }
  });
  return getRoleRequest(db, request.id);
}

export async function createEdit(db, row) {
  const ts = nowIso();
  await run(db, `INSERT INTO edits
    (id, author_id, kind, target_id, title, body, status, reviewer_id, review_note, created_at, reviewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    [row.id, row.authorId, row.kind, row.targetId, row.title, row.body, row.status, row.reviewerId, ts, row.reviewedAt]);
  return getEdit(db, row.id);
}

const EDIT_COLS = "SELECT e.*, u.display_name AS author_name FROM edits e LEFT JOIN users u ON u.id = e.author_id";

export async function getEdit(db, id) {
  return one(db, `${EDIT_COLS} WHERE e.id = ?`, [id]);
}

export async function listEdits(db, user) {
  if (user.role === "admin" || user.role === "editor_senior") {
    return many(db, `${EDIT_COLS} ORDER BY e.created_at DESC`);
  }
  return many(db, `${EDIT_COLS} WHERE e.author_id = ? ORDER BY e.created_at DESC`, [user.id]);
}

export async function createUpload(db, row) {
  await run(db, "INSERT INTO uploads (id, user_id, type, bytes, created_at) VALUES (?, ?, ?, ?, ?)",
    [row.id, row.userId, row.type, row.bytes, nowIso()]);
}

export async function getUpload(db, id) {
  return one(db, "SELECT type, bytes FROM uploads WHERE id = ?", [id]);
}

export async function uploadsExist(db, ids) {
  if (!ids.length) return true;
  const row = await one(db, "SELECT COUNT(*)::int AS n FROM uploads WHERE id = ANY(?)", [ids]);
  return row.n === new Set(ids).size;
}

export async function reviewEdit(db, id, reviewerId, status, note) {
  await run(db, "UPDATE edits SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ? WHERE id = ?",
    [status, reviewerId, note, nowIso(), id]);
  return getEdit(db, id);
}

export async function approvedEdits(db, targetId) {
  return many(db, "SELECT * FROM edits WHERE target_id = ? AND status = 'approved' ORDER BY reviewed_at", [targetId]);
}
