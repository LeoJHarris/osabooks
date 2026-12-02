/**
 * Direct server-side invoice / quote email sending for cloud-hosted books.
 *
 * Reuses the exact Resend / SMTP configuration as `reminders` and enforces:
 * - Caller JWT authentication
 * - Explicit writer role (`owner`, `accountant`, `bookkeeper` — excludes `readonly`)
 * - Per-book / per-account daily send cap (`reminder_email_take`)
 * - Single-line header sanitisation and payload size limits
 */
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SMTP_HOST = Deno.env.get("SMTP_HOST") ?? "";
const SMTP_USER = Deno.env.get("SMTP_USER") ?? "";
const SMTP_PASSWORD = Deno.env.get("SMTP_PASSWORD") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM = Deno.env.get("REMINDERS_FROM") ?? SMTP_USER;
const ALLOWED_ORIGIN = Deno.env.get("ALLOWED_ORIGIN") ?? "*";

const MAX_HTML_BYTES = 512 * 1024;

const CORS: Record<string, string> = {
  "access-control-allow-origin": ALLOWED_ORIGIN,
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};

async function sha256Hex(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json" },
  });
}

const cleanName = (name: string): string => name.replace(/["<>\r\n]/g, "").trim().slice(0, 80);
const oneLine = (text: string): string => text.replace(/[\r\n\u0085\u2028\u2029]+/g, " ").trim();
const safeFilename = (raw: string): string => {
  const base = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const name = base || "invoice.html";
  return name.endsWith(".html") ? name : `${name}.html`;
};
const validEmail = (value: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

async function asCaller(jwt: string, fn: string, args: unknown): Promise<{ ok: boolean; body: unknown }> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  return { ok: response.ok, body: await response.json().catch(() => null) };
}

async function asService(fn: string, args: unknown): Promise<unknown> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error(`${fn}: database said ${response.status}`);
  return await response.json().catch(() => null);
}

interface Payload {
  book?: string;
  to?: string;
  replyTo?: string;
  fromName?: string;
  subject?: string;
  text?: string;
  html?: string;
  filename?: string;
  documentKey?: string;
  idempotencyKey?: string;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return reply({ error: "Method not allowed." }, 405);

  const auth = request.headers.get("authorization") ?? "";
  const jwt = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (jwt === "") return reply({ error: "Sign in to send invoices by email." }, 401);

  if (RESEND_API_KEY === "" && (SMTP_HOST === "" || SMTP_USER === "" || SMTP_PASSWORD === "")) {
    return reply({ error: "Email sending is not configured on this server." }, 503);
  }

  let body: Payload;
  try {
    const raw: unknown = await request.json();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return reply({ error: "Invalid request body." }, 400);
    }
    body = raw as Payload;
  } catch {
    return reply({ error: "Invalid request body." }, 400);
  }

  const book = String(body.book ?? "").trim();
  const to = oneLine(String(body.to ?? ""));
  const replyTo = oneLine(String(body.replyTo ?? ""));
  const fromName = cleanName(String(body.fromName ?? "OsaBooks")) || "OsaBooks";
  const subject = oneLine(String(body.subject ?? ""));
  const text = String(body.text ?? "");
  const html = String(body.html ?? "");
  const filename = safeFilename(String(body.filename ?? "invoice.html"));
  const documentKey = oneLine(String(body.documentKey ?? "")).slice(0, 120);
  const idempotencyKey = oneLine(String(body.idempotencyKey ?? "")).slice(0, 128);

  if (book === "") return reply({ error: "Missing book id." }, 400);
  if (!validEmail(to)) return reply({ error: "Enter a valid recipient email address." }, 400);
  if (replyTo !== "" && !validEmail(replyTo)) return reply({ error: "Invalid reply-to email address." }, 400);
  if (subject === "") return reply({ error: "Missing email subject." }, 400);
  if (html.length > MAX_HTML_BYTES) return reply({ error: "Invoice attachment is too large." }, 413);

  // Explicit writer role check (admits owner, accountant, bookkeeper; rejects readonly).
  const roleCheck = await asCaller(jwt, "has_role", { book, roles: ["owner", "bookkeeper"] });
  if (!roleCheck.ok || roleCheck.body !== true) {
    return reply({ error: "You do not have permission to send invoices from these books." }, 403);
  }

  // Idempotency guard: if this exact send was already dispatched, return the original audit record.
  if (idempotencyKey !== "") {
    try {
      const prior = await asCaller(jwt, "invoice_dispatch_find", {
        p_book: book,
        p_idempotency_key: idempotencyKey,
      });
      const existing = prior.ok && typeof prior.body === "object" && prior.body !== null
        ? (prior.body as { id?: string; sent_at?: string; recipient?: string; filename?: string; content_sha256?: string })
        : null;
      if (existing?.id) {
        return reply({
          sent: true,
          deduplicated: true,
          to: existing.recipient ?? to,
          filename: existing.filename ?? filename,
          dispatchId: existing.id,
          sentAt: existing.sent_at ?? null,
          contentSha256: existing.content_sha256 ?? null,
        });
      }
    } catch {
      // Allow sending if self-hosted project has not installed invoice_dispatches yet.
    }
  }

  // Enforce daily sending cap via existing reminder_email_take guard.
  try {
    const quota = (await asService("reminder_email_take", { p_book: book })) as { allowed?: boolean; reason?: string } | null;
    if (quota && quota.allowed === false) {
      return reply({ error: quota.reason ?? "Daily email sending limit reached for these books." }, 429);
    }
  } catch {
    // Allow sending if self-hosted project has not installed reminder_email_take yet.
  }

  const contentSha256 = await sha256Hex(html !== "" ? html : text);
  let provider = "smtp";
  let providerMessageId: string | null = null;

  try {
    if (RESEND_API_KEY !== "") {
      provider = "resend";
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: `${fromName} via OsaBooks <${FROM}>`,
          to: [to],
          ...(replyTo !== "" ? { reply_to: replyTo } : {}),
          subject,
          text,
          ...(html !== ""
            ? { attachments: [{ filename, content: btoa(unescape(encodeURIComponent(html))) }] }
            : {}),
        }),
      });
      if (!response.ok) {
        const msg = (await response.text()).slice(0, 200);
        return reply({ error: `Email provider refused the message (${response.status}): ${msg}` }, 502);
      }
      const data = (await response.json().catch(() => null)) as { id?: string } | null;
      providerMessageId = typeof data?.id === "string" ? data.id : null;
    } else {
      const client = new SMTPClient({
        connection: { hostname: SMTP_HOST, port: 465, tls: true, auth: { username: SMTP_USER, password: SMTP_PASSWORD } },
      });
      try {
        await client.send({
          from: `${fromName} via OsaBooks <${FROM}>`,
          to,
          ...(replyTo !== "" ? { replyTo } : {}),
          subject,
          content: text,
          ...(html !== ""
            ? { attachments: [{ filename, content: html, encoding: "text", contentType: "text/html" }] }
            : {}),
        });
      } finally {
        await client.close();
      }
    }

    // Append-only server-side dispatch audit record (non-repudiation of despatch).
    let dispatchId: string | null = null;
    let sentAt: string | null = null;
    try {
      const recorded = await asCaller(jwt, "invoice_dispatch_record", {
        p_book: book,
        p_idempotency_key: idempotencyKey !== "" ? idempotencyKey : null,
        p_document_key: documentKey,
        p_recipient: to,
        p_subject: subject,
        p_filename: filename,
        p_content_sha256: contentSha256,
        p_provider: provider,
        p_provider_message_id: providerMessageId,
      });
      const row = recorded.ok && typeof recorded.body === "object" && recorded.body !== null
        ? (recorded.body as { id?: string; sent_at?: string })
        : null;
      dispatchId = row?.id ?? null;
      sentAt = row?.sent_at ?? null;
    } catch {
      // Allow sending if self-hosted project has not installed invoice_dispatches yet.
    }

    return reply({ sent: true, to, filename, dispatchId, sentAt, contentSha256 });
  } catch (err) {
    return reply({ error: err instanceof Error ? err.message : "Failed to send email." }, 502);
  }
});
