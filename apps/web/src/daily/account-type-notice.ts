import { unknownTypesIn, unreadTaxCodesIn } from "@nzosa/core";
import type { Account } from "@nzosa/core";

/**
 * What to say about account types no report knows (account-types.ts in core).
 * One wording, for the import that brings them in and the chart page that
 * holds them.
 */
export function unknownTypesSaid(types: readonly string[]): string {
  const named = listed(types);
  return (
    `${types.length === 1 ? "One account type" : `${types.length} account types`} in this chart ` +
    `${types.length === 1 ? "is" : "are"} not one any report knows: ${named}. ` +
    "Accounts of that type are marked as not placed on the balance sheet and left out of the profit, " +
    "until their type is set on Entities & accounts."
  );
}

/** What to say about tax codes nothing reads (`unreadTaxCodesIn` in core). */
export function unreadTaxCodesSaid(codes: readonly string[]): string {
  return (
    `${codes.length === 1 ? "One tax code" : `${codes.length} tax codes`} in this chart ` +
    `${codes.length === 1 ? "does" : "do"} not say how GST is treated: ${listed(codes)}. ` +
    "Accounts with " + (codes.length === 1 ? "it" : "them") + " are taken as standard-rated (GST charged or claimed) " +
    "until their tax code is set on Entities & accounts."
  );
}

/** Everything to say about a chart as it comes in or is held: types, then tax codes. */
export function chartWarnings(chart: readonly Account[]): string[] {
  const out: string[] = [];
  const types = unknownTypesIn(chart);
  if (types.length > 0) out.push(unknownTypesSaid(types));
  const codes = unreadTaxCodesIn(chart);
  if (codes.length > 0) out.push(unreadTaxCodesSaid(codes));
  return out;
}

function listed(items: readonly string[]): string {
  return items.slice(0, 6).map((t) => `"${t}"`).join(", ") + (items.length > 6 ? `, and ${items.length - 6} more` : "");
}
