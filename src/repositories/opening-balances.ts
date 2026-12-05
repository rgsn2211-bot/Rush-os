import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { OpeningBalance } from "@/types/money";

/**
 * What an account held before the ledger began.
 *
 * Both writes go through Postgres functions: the declaration and its tagged
 * cash movement have to land together, or the account's balance disagrees with
 * the record that is supposed to explain it.
 */

export async function listOpeningBalances(
  db: SupabaseClient,
): Promise<OpeningBalance[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(db.from("account_opening_balances").select("*")),
  );
  return data.map(toOpeningBalance);
}

/** Set or replace one account's opening balance. Returns its id. */
export async function recordOpeningBalance(
  db: SupabaseClient,
  input: {
    account: "register" | "bank";
    effectiveOn: string;
    amountFils: number;
    note: string | null;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("record_opening_balance", {
    p_account: input.account,
    p_effective_on: input.effectiveOn,
    p_amount_fils: input.amountFils,
    p_note: input.note,
    p_actor: input.actor,
  });
  if (error) throw error;
  return String(data);
}

/** Remove an opening balance and reverse its ledger movement. */
export async function deleteOpeningBalance(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.rpc("delete_opening_balance", { p_id: id });
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toOpeningBalance(row: any): OpeningBalance {
  return {
    id: row.id,
    account: row.account,
    effectiveOn: row.effective_on,
    amountFils: Number(row.amount_fils),
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
