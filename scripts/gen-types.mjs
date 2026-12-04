#!/usr/bin/env node
/**
 * Generate src/types/database.ts from the ISOLATED dev cluster.
 *
 * Why not `supabase gen types`: it runs pg_meta inside a Docker container, and
 * there is no Docker daemon here. More importantly it reads the LINKED project
 * — production — which only has the migrations already approved, so it would
 * emit types missing every table and column added in this branch and the
 * compiler would then "helpfully" confirm the new code is wrong.
 *
 * Reads the JSON that supabase/gen-types.sql produces on stdin and writes the
 * file. Run it with `npm run db:types` (which is `scripts/dev-db.sh types`), so
 * the migrations are replayed first and the types describe the branch.
 */
import { readFileSync, writeFileSync } from "node:fs";

const schema = JSON.parse(readFileSync(0, "utf8"));

/** Postgres type → TypeScript. Anything unlisted becomes `unknown`, loudly. */
const SCALARS = {
  uuid: "string",
  text: "string",
  "character varying": "string",
  character: "string",
  citext: "string",
  bigint: "number",
  integer: "number",
  smallint: "number",
  numeric: "number",
  "double precision": "number",
  real: "number",
  boolean: "boolean",
  date: "string",
  "timestamp with time zone": "string",
  "timestamp without time zone": "string",
  "time without time zone": "string",
  interval: "string",
  json: "Json",
  jsonb: "Json",
  bytea: "string",
};

const enumNames = new Set(schema.enums.map((e) => e.name));
const unknownTypes = new Set();

function tsType(col) {
  const base = col.type.replace(/\[\]$/, "");
  const isArray = col.type.endsWith("[]");

  let ts;
  if (enumNames.has(base)) {
    ts = `Database["public"]["Enums"][${JSON.stringify(base)}]`;
  } else if (SCALARS[base]) {
    ts = SCALARS[base];
  } else {
    unknownTypes.add(base);
    ts = "unknown";
  }

  if (isArray) ts = `${ts}[]`;
  return ts;
}

const quote = (name) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name));

function rowFields(columns) {
  return columns
    .map((c) => {
      const t = tsType(c);
      return `          ${quote(c.name)}: ${t}${c.nullable ? " | null" : ""};`;
    })
    .join("\n");
}

function insertFields(columns) {
  return columns
    .filter((c) => !c.generated)
    .map((c) => {
      const t = tsType(c);
      // Optional when the database can fill it in: a default, or a null it
      // accepts. Everything else must be supplied, which is the point — it is
      // how a forgotten NOT NULL column becomes a compile error.
      const optional = c.has_default || c.nullable;
      return `          ${quote(c.name)}${optional ? "?" : ""}: ${t}${c.nullable ? " | null" : ""};`;
    })
    .join("\n");
}

function updateFields(columns) {
  return columns
    .filter((c) => !c.generated)
    .map((c) => {
      const t = tsType(c);
      return `          ${quote(c.name)}?: ${t}${c.nullable ? " | null" : ""};`;
    })
    .join("\n");
}

const tables = schema.tables.filter((t) => t.kind === "table");
const views = schema.tables.filter((t) => t.kind === "view");

const tableBlock = (t) => `      ${quote(t.name)}: {
        Row: {
${rowFields(t.columns)}
        };
        Insert: {
${insertFields(t.columns)}
        };
        Update: {
${updateFields(t.columns)}
        };
      };`;

const viewBlock = (t) => `      ${quote(t.name)}: {
        Row: {
${rowFields(t.columns)}
        };
      };`;

const enumBlock = (e) =>
  `      ${quote(e.name)}: ${e.values.map((v) => JSON.stringify(v)).join(" | ")};`;

// Argument and return types are kept as the SQL text. Parsing plpgsql
// signatures into TypeScript would be a second, unverified source of truth
// about what these functions take; the repositories pass their arguments
// explicitly and the SQL tests check the real thing.
const functionBlock = (f) => `      /** (${f.args}) returns ${f.returns} */
      ${quote(f.name)}: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };`;

const out = `/**
 * GENERATED FILE — do not edit by hand.
 *
 * Written by \`npm run db:types\` from the isolated dev cluster
 * (scripts/dev-db.sh), which has every migration in this branch applied. It
 * therefore describes the schema this branch EXPECTS, which is not yet the
 * schema production has: the migrations under supabase/migrations await the
 * owner's approval before being applied there.
 *
 * ${tables.length} tables, ${views.length} views, ${schema.enums.length} enums, ${schema.functions.length} functions.
 */

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export interface Database {
  public: {
    Tables: {
${tables.map(tableBlock).join("\n")}
    };
    Views: {
${views.map(viewBlock).join("\n")}
    };
    Functions: {
${schema.functions.map(functionBlock).join("\n")}
    };
    Enums: {
${schema.enums.map(enumBlock).join("\n")}
    };
  };
}

/** Row type of a table or view, e.g. \`Tables<"expenses">\`. */
export type Tables<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Row"];

/** Insert type of a table, e.g. \`InsertTable<"expenses">\`. */
export type InsertTable<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Insert"];

/** Update type of a table, e.g. \`UpdateTable<"expenses">\`. */
export type UpdateTable<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Update"];
`;

writeFileSync("src/types/database.ts", out);

if (unknownTypes.size > 0) {
  // Not fatal, but it must not pass quietly: an `unknown` column silently
  // weakens every query that touches it.
  console.error(
    `warning: no TypeScript mapping for ${[...unknownTypes].join(", ")} — ` +
      `those columns are typed \`unknown\`. Add them to SCALARS in ${
        import.meta.url.split("/").pop()
      }.`,
  );
}

console.log(
  `src/types/database.ts — ${tables.length} tables, ${views.length} views, ` +
    `${schema.enums.length} enums, ${schema.functions.length} functions`,
);
