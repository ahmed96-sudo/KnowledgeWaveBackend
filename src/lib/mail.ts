import nodemailer from "nodemailer";
import { config } from "../config.js";

// Dev: Mailpit (docker compose) catches everything; open http://localhost:8025 to read it (no login, no TLS).
// Production: set SMTP_USER/SMTP_PASS: the connection then uses TLS (implicit on port 465, STARTTLS otherwise).
const transport = nodemailer.createTransport({
  host: config.SMTP_HOST,
  port: config.SMTP_PORT,
  secure: config.SMTP_PORT === 465,
  ...(config.SMTP_USER ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASS } } : { ignoreTLS: true }),
});

export function sendMail(msg: { to: string; subject: string; text: string; html?: string; replyTo?: string }) {
  return transport.sendMail({ from: config.MAIL_FROM, ...msg });
}
