/**
 * PII redaction for text and structured data sent to Ask AI providers.
 *
 * Masks bank account numbers, email addresses, phone numbers, and NZ IRD/GST
 * numbers across common punctuation, whitespace, Unicode dash, and fullwidth
 * digit variants while preserving dates, dollar amounts, and in-app `app:` links.
 */

const DASH = "[\\s.\\-/\\u2010-\\u2015\\u2212\\uFE63\\uFF0D]";
const BANK_SEP = "[\\s.\\-/\\u2010-\\u2015\\u2212\\uFE63\\uFF0D]";
const IRD_SEP = "[\\s.\\-\\u2010-\\u2015\\u2212\\uFE63\\uFF0D]";

const FULLWIDTH_DIGITS = /[\uFF10-\uFF19]/g;
const NZ_BANK_FORMATTED = new RegExp(`(?<!\\d)\\d{2}${BANK_SEP}\\d{4}${BANK_SEP}\\d{7}${BANK_SEP}\\d{2,3}(?!\\d)`, "g");
const BANK_COMPACT = /(?<!\d)\d{15,16}(?!\d)/g;
const EMAIL = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const PHONE_INTL = new RegExp(
  `(?<![\\p{L}\\p{N}])\\+\\d{1,3}[\\s.\\-\\u2010-\\u2015()]*(?:\\(0\\)[\\s.\\-\\u2010-\\u2015()]*)?(?:\\d[\\s.\\-\\u2010-\\u2015()]*){7,12}\\d(?![\\p{L}\\p{N}])`,
  "gu",
);
const PHONE_MOBILE = new RegExp(`(?<!\\d)(?:\\(?02\\d\\)?|04\\d{2})${IRD_SEP}?\\d{3}${IRD_SEP}?\\d{3,4}(?!\\d)`, "g");
const PHONE_LANDLINE = new RegExp(`(?<!\\d)\\(?0[2-9]\\)?${IRD_SEP}\\d{3,4}${IRD_SEP}\\d{4}(?!\\d)`, "g");
const PHONE_TOLLFREE = new RegExp(`(?<!\\d)0(?:800|508)${IRD_SEP}\\d{3}${IRD_SEP}\\d{3,4}(?!\\d)`, "g");
const IRD_FORMATTED = new RegExp(`(?<!\\d)\\d{2,3}${IRD_SEP}\\d{3}${IRD_SEP}\\d{3}(?!\\d)`, "g");
const IRD_COMPACT = /(?<!\d\.)(?<!\d)\d{8,9}(?!\.\d)(?!\d)/g;

/** Normalise fullwidth digits and fullwidth @ so obfuscated identifiers still match. */
function normaliseForRedaction(text: string): string {
  return text
    .replace(FULLWIDTH_DIGITS, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/\uFF20/g, "@");
}

/** Mask bank accounts, emails, phone numbers, and IRD/GST numbers in free text. */
export function redactPii(text: string): string {
  if (text === "") return text;
  return normaliseForRedaction(text)
    .replace(NZ_BANK_FORMATTED, "[bank account]")
    .replace(BANK_COMPACT, "[bank account]")
    .replace(EMAIL, "[email]")
    .replace(PHONE_INTL, "[phone]")
    .replace(PHONE_MOBILE, "[phone]")
    .replace(PHONE_LANDLINE, "[phone]")
    .replace(PHONE_TOLLFREE, "[phone]")
    .replace(IRD_FORMATTED, "[IRD number]")
    .replace(IRD_COMPACT, "[IRD number]");
}

const PRESERVE_KEYS = new Set(["id", "link", "openReport", "openPage", "openReconcile"]);

/** Recursively redact PII from structured tool/snapshot payloads while keeping internal links/ids intact. */
export function redactForAi<T>(value: T): T {
  if (typeof value === "string") {
    return (value.startsWith("app:") ? value : redactPii(value)) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactForAi(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = PRESERVE_KEYS.has(k) && typeof v === "string" ? v : redactForAi(v);
    }
    return out as T;
  }
  return value;
}

export { DASH };
