export const ROLES = {
  usuario: "Usuário",
  editor_junior: "Editor júnior",
  editor_senior: "Editor sênior",
  admin: "Admin",
  videomaker: "VideoMaker",
  tradutor: "Tradutor"
};

const SENIOR_CAN_GRANT = new Set(["editor_junior", "videomaker", "tradutor"]);
const TEXT_KINDS = new Set(["class_text", "dungeon_text"]);

export function roleLabel(role) {
  return ROLES[role] || ROLES.usuario;
}

export function canApproveEdits(role) {
  return role === "admin" || role === "editor_senior";
}

export function canGrant(actorRole, requestedRole) {
  if (!ROLES[requestedRole] || requestedRole === "usuario") return false;
  if (actorRole === "admin") return true;
  if (actorRole === "editor_senior") return SENIOR_CAN_GRANT.has(requestedRole);
  return false;
}

export function canSubmit(role, kind) {
  if (kind === "video") return role === "videomaker" || role === "editor_senior" || role === "admin";
  if (TEXT_KINDS.has(kind)) return role === "editor_junior" || role === "tradutor" || role === "editor_senior" || role === "admin";
  return false;
}

export function publishesImmediately(role) {
  return role === "admin" || role === "editor_senior";
}
