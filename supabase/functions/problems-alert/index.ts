/**
 * Telling the site's owner what needs attention in the books online.
 *
 * Started by pg_cron each morning (see the 20261130120000_book_problems
 * migration), with the key the morning run uses, so only the database can
 * start it. It reads the open problems the app has noted (book_problems) and,
 * when any is new since the last day, emails the owner's alert address: which
 * books, what kind, which codes and accounts, which part of the app posted it.
 * No amounts, narrations or contacts: the table does not hold them.
 *
 * Nothing new, nothing sent. Deploy with --no-verify-jwt: pg_cron has no user
 * to sign in as; the x-nightly-key header is the check instead.
 */

import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const KEY = Deno.env.get("NIGHTLY_KEY") ?? "";
const SMTP_HOST = Deno.env.get("SMTP_HOST") ?? "";
const SMTP_USER = Deno.env.get("SMTP_USER") ?? "";
const SMTP_PASSWORD = Deno.env.get("SMTP_PASSWORD") ?? "";
const ALERT_EMAIL = Deno.env.get("ALERT_EMAIL") ?? "";

interface Row {
  book_id: string;
  book_name: string;
  key: string;
  kind: string;
  code: string;
  name: string;
  sources: string[];
  count: number;
  accounts: string[];
  from_date: string | null;
  to_date: string | null;
  first_seen: string;
  is_new: boolean;
}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Constant-time comparison, so the key cannot be found by timing. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const KIND: Record<string, string> = {
  "unbalanced-journal": "Journals that do not balance (a fault in the app)",
  "missing-account": "Posted to a code not in the chart",
  "no-type": "Account with no type, posted to",
  "unknown-type": "Account type no report knows",
  "unread-tax-code": "Tax code nothing reads (taken as standard-rated)",
};

/** One problem in a line or two of plain text. */
export function describe(row: Row): string {
  const dates = row.from_date === null ? "" : row.from_date === row.to_date ? `, ${row.from_date}` : `, ${row.from_date} to ${row.to_date}`;
  const from = row.sources.length > 0 ? ` from ${row.sources.join(", ")}` : "";
  const accounts = row.accounts.length > 0 ? `\n      ${row.accounts.join("; ")}` : "";
  return `    - ${KIND[row.kind] ?? row.kind}: ${row.code}${row.name !== "" && row.name !== row.code ? ` ${row.name}` : ""} (${row.count}${from}${dates})${accounts}`;
}

/** The email's text: what is new first, then what is still open, by books. */
export function digest(rows: readonly Row[]): { subject: string; text: string } | null {
  const fresh = rows.filter((r) => r.is_new);
  if (fresh.length === 0) return null;
  const byBook = (list: readonly Row[]): string[] => {
    const books = new Map<string, Row[]>();
    for (const row of list) books.set(row.book_id, [...(books.get(row.book_id) ?? []), row]);
    return [...books.values()].flatMap((one) => [`  ${one[0]!.book_name} (${one[0]!.book_id})`, ...one.map(describe)]);
  };
  const still = rows.filter((r) => !r.is_new);
  const bookCount = new Set(fresh.map((r) => r.book_id)).size;
  const subject = `OsaBooks: ${fresh.length} new ${fresh.length === 1 ? "problem" : "problems"} in ${bookCount} ${bookCount === 1 ? "set" : "sets"} of books`;
  const text = [
    "New since yesterday:",
    ...byBook(fresh),
    "",
    ...(still.length > 0 ? [`Still open from before (${still.length}):`, ...byBook(still), ""] : []),
    "Each is worked out from the books themselves by the app (book-problems.ts). It is marked resolved once the books no longer show it.",
  ].join("\n");
  return { subject, text };
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return reply({ error: "POST only" }, 405);
  const sent = request.headers.get("x-nightly-key") ?? "";
  if (KEY === "" || !same(sent, KEY)) return reply({ error: "not allowed" }, 401);

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/book_problems_digest`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ since }),
  });
  if (!response.ok) return reply({ error: `reading the problems: database said ${response.status}` }, 502);
  const rows = (await response.json()) as Row[];
  const mail = digest(rows);
  if (mail === null) return reply({ sent: false, said: "nothing new", open: rows.length });
  if (SMTP_HOST === "" || SMTP_USER === "" || SMTP_PASSWORD === "" || ALERT_EMAIL === "") {
    return reply({ sent: false, said: "email is not set up", open: rows.length });
  }

  const client = new SMTPClient({
    connection: { hostname: SMTP_HOST, port: 465, tls: true, auth: { username: SMTP_USER, password: SMTP_PASSWORD } },
  });
  try {
    await client.send({ from: `OsaBooks <${SMTP_USER}>`, to: ALERT_EMAIL, subject: mail.subject, content: mail.text });
    return reply({ sent: true, open: rows.length });
  } catch (error) {
    return reply({ sent: false, said: error instanceof Error ? error.message : "could not send" }, 502);
  } finally {
    // A connection that will not close after the send is not the answer: the
    // send's own outcome, sent or not, is.
    try {
      await client.close();
    } catch {
      // Nothing more to do with it.
    }
  }
});
