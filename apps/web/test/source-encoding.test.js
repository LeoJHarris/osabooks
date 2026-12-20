import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// F10: a merge once saved UTF-8 source read as Windows-1252, and every star on
// Reports showed as "â˜…" and every dash as "â€”". Such text is UTF-8's lead
// bytes shown as Latin letters; it never belongs in source, so any found fails.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const GARBLED = /â€|â˜|Ã[\u0080-¿]|Â[ -¿]/;
const SKIP = new Set(["node_modules", "dist", ".git", "release", "build", "out"]);

function* sources(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) yield* sources(path);
    else if (/\.(ts|js|mjs|html|css|json|md)$/.test(name) && stat.size < 5_000_000) yield path;
  }
}

test("no source file holds UTF-8 text garbled as Windows-1252", () => {
  const found = [];
  for (const top of ["apps/web/src", "apps/web/public", "packages/core/src", "packages/mcp/src", "pro"]) {
    const dir = join(repo, top);
    if (!existsSync(dir)) continue;
    for (const file of sources(dir)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (GARBLED.test(line)) found.push(`${relative(repo, file)}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(found, [], `garbled text (re-save as UTF-8): ${found.slice(0, 20).join(", ")}`);
});
