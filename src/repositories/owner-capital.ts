import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, type DbRow } from "./paged";
import type { OwnerCapitalEntry, OwnerCapitalKind } from "@/types/money";

/**
 * The owner's own money in and out of the shop.
 *
 * All three writes go through Postgres functions. An entry and its tagged cash
 * movement have to land together: an entry with no movement claims money moved
 * when no account changed, and a movement with no entry is the untyped row this
 * feature exists to replace.
 */

export async function listOwnerCapital(
  db: SupabaseClient,
): Promise<OwnerCapitalEntry[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("owner_capital_entries")
      .select("*")
      .order("occurred_on", { ascending: false })
      .order("id", { ascending: true }),
  );
  return data.map(toOwnerCapitalEntry);
}

/** Record money the owner put in or took out, with its movement. Returns its id. */
export async function recordOwnerCapitalEntry(
  db: SupabaseClient,
  input: {
    kind: OwnerCapitalKind;
    account: "register" | "bank";
    amountFils: number;
    occurredOn: string;
    note: string | null;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("record_owner_capital", {
    p_kind: input.kind,
    p_account: input.account,
    p_amount_fils: input.amountFils,
    p_occurred_on: input.occurredOn,
    p_note: input.note,
    p_actor: input.actor,
  });
  if (error) throw error;
  return String(data);
}

/**
 * Label a movement that is already in the ledger as owner capital.
 *
 * No kind, amount, account or date: all four are read off the movement, so the
 * entry cannot describe something other than the money it points at. Moves no
 * money — the movement is adopted, not re-posted.
 */
export async function classifyCashMovementAsCapital(
  db: SupabaseClient,
  movementId: string,
  note: string | null,
  actor: string,
): Promise<string> {
  const { data, error } = await db.rpc("classify_cash_movement_as_capital", {
    p_movement_id: movementId,
    p_note: note,
    p_actor: actor,
  });
  if (error) throw error;
  return String(data);
}

/**
 * Remove a capital entry.
 *
 * An entry that posted its own movement takes it along; one that adopted an
 * existing movement leaves it in the ledger, un-labelled. Removing a label must
 * never destroy a recorded payment.
 */
export async function deleteOwnerCapitalEntry(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.rpc("delete_owner_capital", { p_id: id });
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toOwnerCapitalEntry(row: any): OwnerCapitalEntry {
  return {
    id: row.id,
    kind: row.kind,
    account: row.account,
    amountFils: Number(row.amount_fils),
    occurredOn: row.occurred_on,
    note: row.note,
    adoptedMovement: Boolean(row.adopted_movement),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
