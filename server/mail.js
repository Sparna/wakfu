import nodemailer from "nodemailer";

function transport() {
  if (!process.env.SMTP_HOST) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "1",
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || "" } : undefined
  });
}

export function adminAddress() {
  return String(process.env.ADMIN_EMAILS || "").split(",").map((item) => item.trim()).find(Boolean) || "";
}

async function deliver({ to, subject, text }) {
  const sender = transport();
  if (!sender) {
    console.log(`[conta] ${subject} para ${to}:\n${text}`);
    return { delivered: false };
  }
  await sender.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to,
    subject,
    text
  });
  return { delivered: true };
}

export async function sendMagicLink({ to, url }) {
  return deliver({
    to,
    subject: "Entrar na Jornada no Wakfu",
    text: `Use este link para entrar. Ele vale por 20 minutos e só funciona uma vez.\n\n${url}\n`
  });
}

export async function sendConfirmLink({ to, url }) {
  return deliver({
    to,
    subject: "Confirme o seu e-mail na Jornada no Wakfu",
    text: `Abra este link para ativar a sua conta. Ele vale por 20 minutos e só funciona uma vez.\n\n${url}\n\nSe não foi você que pediu, ignore este e-mail: nenhuma conta é criada sem este link.\n`
  });
}

export async function notifyAdmin({ subject, text }) {
  const to = adminAddress();
  if (!to) {
    console.log(`[conta] aviso sem admin: ${subject}\n${text}`);
    return { delivered: false };
  }
  try {
    return await deliver({ to, subject, text });
  } catch (error) {
    console.error(`[conta] falha ao avisar ${to}: ${error.message}`);
    return { delivered: false };
  }
}
