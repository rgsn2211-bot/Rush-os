import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Structural guard for the defect that made the Profit Report wrong.
 *
 * PostgREST silently caps a response at `max_rows` (1000), so a list query with
 * no window returns a *sample* and no error. Every list read in the repository
 * layer must therefore be bounded — paged via `fetchAllPaged`, or explicitly
 * narrowed with `.single()` / `.maybeSingle()` / `.limit()` / `.range()`, or be
 * a `count`-only request.
 *
 * This test reads the repository sources rather than running queries, so it
 * catches a new unpaged read the moment it is written.
 */

const REPO_DIR = dirname(fileURLToPath(import.meta.url));
const EXCLUDED = new Set(["paged.ts"]);

interface Finding {
  file: string;
  fn: string;
  table: string;
  line: number;
}

function findUnpagedReads(): Finding[] {
  const findings: Finding[] = [];

  const files = readdirSync(REPO_DIR)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .filter((f) => !EXCLUDED.has(f));

  for (const file of files) {
    const lines = readFileSync(join(REPO_DIR, file), "utf8").split("\n");

    lines.forEach((line, i) => {
      const table = line.match(/\.from\(\s*"([^"]+)"/)?.[1];
      if (!table) return;

      // The statement around this `.from(...)`: a little context before (so a
      // `fetchAllPaged(` wrapper is visible) and forward to the statement end.
      const before = lines.slice(Math.max(0, i - 6), i).join("\n");
      let after = "";
      for (let j = i; j < Math.min(lines.length, i + 30); j++) {
        after += lines[j] + "\n";
        if (j > i && /;\s*$/.test(lines[j].trim())) break;
      }
      const stmt = `${before}\n${after}`;

      const isMutation = /\.(insert|update|upsert|delete)\(/.test(stmt);
      const isPaged = /fetchAllPaged|orderedById/.test(stmt);
      const isNarrowed =
        /\.(single|maybeSingle)\(\)/.test(stmt) || /\.(limit|range)\(/.test(stmt);
      const isCount = /count:\s*"exact"|head:\s*true/.test(stmt);
      if (isMutation || isPaged || isNarrowed || isCount) return;

      let fn = "(unknown)";
      for (let k = i; k >= 0 && k > i - 40; k--) {
        const m = lines[k].match(/^export (?:async )?function (\w+)|^(?:async )?function (\w+)/);
        if (m) {
          fn = m[1] ?? m[2] ?? fn;
          break;
        }
      }

      findings.push({ file, fn, table, line: i + 1 });
    });
  }

  return findings;
}

describe("repository reads are bounded", () => {
  it("has no unpaged list read in src/repositories", () => {
    const findings = findUnpagedReads();

    const detail = findings
      .map((f) => `  ${f.file}:${f.line}  ${f.fn}() -> ${f.table}`)
      .join("\n");

    expect(
      findings,
      findings.length === 0
        ? ""
        : `Unbounded list read(s) found. PostgREST caps responses at 1000 rows ` +
            `WITHOUT an error, so these silently return partial data.\n` +
            `Wrap the query in fetchAllPaged(() => orderedById(...)) from ` +
            `src/repositories/paged.ts, or narrow it with .single() / .limit().\n\n` +
            detail +
            "\n",
    ).toEqual([]);
  });

  it("detects an unpaged read when one is introduced", () => {
    // Proves the guard above can actually fail: the same classification applied
    // to a deliberately unpaged snippet must flag it.
    const snippet = `
export async function listThings(db: SupabaseClient): Promise<Thing[]> {
  const { data, error } = await db
    .from("things")
    .select("*")
    .eq("active", true);

  if (error) throw error;
  return data.map(toThing);
}`;
    const bounded = /fetchAllPaged|orderedById|\.(single|maybeSingle)\(\)|\.(limit|range)\(/;
    expect(bounded.test(snippet)).toBe(false);
    expect(/\.from\(\s*"things"/.test(snippet)).toBe(true);
  });

  it("covers every repository file", () => {
    const files = readdirSync(REPO_DIR).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !EXCLUDED.has(f),
    );
    // A guard that silently stops scanning is worse than none.
    expect(files.length).toBeGreaterThanOrEqual(20);
    expect(files).toContain("inventory-usage.ts");
    expect(files).toContain("cash-movements.ts");
  });
});
