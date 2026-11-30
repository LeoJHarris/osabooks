/**
 * What to say about account types no report knows (account-types.ts in core).
 * One wording, for the import that brings them in and the chart page that
 * holds them.
 */
export function unknownTypesSaid(types: readonly string[]): string {
  const named = types.slice(0, 6).map((t) => `"${t}"`).join(", ") + (types.length > 6 ? `, and ${types.length - 6} more` : "");
  return (
    `${types.length === 1 ? "One account type" : `${types.length} account types`} in this chart ` +
    `${types.length === 1 ? "is" : "are"} not one any report knows: ${named}. ` +
    "Accounts of that type are marked as not placed on the balance sheet and left out of the profit, " +
    "until their type is set on Entities & accounts."
  );
}
