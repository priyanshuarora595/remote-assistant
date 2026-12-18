/**
 * Sending email from the relay, via a free-tier provider:
 *   EMAIL_PROVIDER=brevo   EMAIL_API_KEY=<Brevo API key>   EMAIL_FROM="Remote Assistant <you@example.com>"
 *       free: 300 emails/day; the sender address just needs verifying in Brevo (no domain needed)
 *   EMAIL_PROVIDER=resend  EMAIL_API_KEY=<Resend API key>  EMAIL_FROM="Remote Assistant <ra@your-domain>"
 *       free: 3,000 emails/month; needs a domain you verify in Resend
 *   EMAIL_PROVIDER=smtp    SMTP_HOST, SMTP_PORT (465 TLS / 587 STARTTLS), SMTP_USER, SMTP_PASS, EMAIL_FROM
 *       e.g. Gmail: smtp.gmail.com, 465, you@gmail.com, an App Password (needs 2-Step Verification)
 *   EMAIL_PROVIDER=log     (local development only) prints emails to the relay's console
 */
import { sendSmtp, smtpConfigFromEnv } from "./smtp";

export interface EmailEnv {
  EMAIL_PROVIDER?: string;
  EMAIL_API_KEY?: string;
  EMAIL_FROM?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_TLS?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export function emailConfigured(env: EmailEnv): boolean {
  const p = env.EMAIL_PROVIDER;
  if (p === "log") return true;
  if (p === "smtp") return !!smtpConfigFromEnv(env) && !!(env.EMAIL_FROM || env.SMTP_USER);
  return (p === "brevo" || p === "resend") && !!env.EMAIL_API_KEY && !!env.EMAIL_FROM;
}

function parseFrom(from: string): { name: string; email: string } {
  const m = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1] || "Remote Assistant", email: m[2] } : { name: "Remote Assistant", email: from.trim() };
}

export async function sendEmail(env: EmailEnv, mail: Mail): Promise<void> {
  const provider = env.EMAIL_PROVIDER;
  if (provider === "log") {
    console.log(`[email] to=${mail.to} subject=${JSON.stringify(mail.subject)}\n${mail.text}`);
    return;
  }
  if (!emailConfigured(env)) throw new Error("email is not configured on this relay");
  if (provider === "smtp") {
    // With Gmail the sender must be the signed-in account (or one of its verified aliases).
    return sendSmtp(smtpConfigFromEnv(env)!, { from: parseFrom(env.EMAIL_FROM || env.SMTP_USER!), to: mail.to, subject: mail.subject, text: mail.text });
  }
  const from = parseFrom(env.EMAIL_FROM!);
  let res: Response;
  if (provider === "brevo") {
    res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.EMAIL_API_KEY!, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: from, to: [{ email: mail.to }], subject: mail.subject, textContent: mail.text }),
    });
  } else {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.EMAIL_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: [mail.to], subject: mail.subject, text: mail.text }),
    });
  }
  if (!res.ok) throw new Error(`email provider error ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
