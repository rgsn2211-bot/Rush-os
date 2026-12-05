import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { BalanceAdjustment, CashAccount } from "@/types/money";

/**
 * Record a counted balance and post its difference, in one transaction.
 *
 * The expectation is computed inside the function, as the account's ledger
 * balance on `occurredOn` — not today's all-time balance, which is what a
 * backdated check used to be measured against. Computing it there also means it
 * is read in the same transaction that writes it, so a movement posted
 * meanwhile cannot leave a stored expectation that was never true.
 */
export async function recordBalanceCheck(
  db: SupabaseClient,
  input: {
    account: CashAccount;
    occurredOn: string;
    actualFils: number;
    affectsPl: boolean;
    note?: string;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("record_balance_check", {
    p_account: input.account,
    p_occurred_on: input.occurredOn,
    p_actual_fils: input.actualFils,
    p_affects_pl: input.affectsPl,
    p_note: input.note ?? null,
    p_actor: input.actor,
  });
  if (error) throw error;
  return data as string;
}

/** Delete a balance check and reverse its movement, together. */
export async function deleteBalanceCheck(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.rpc("delete_balance_check", { p_id: id });
  if (error) throw error;
}

export async function listBalanceAdjustments(
  db: SupabaseClient,
): Promise<BalanceAdjustment[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("balance_adjustments")
        .select("*")
        .order("occurred_on", { ascending: false })
        .order("created_at", { ascending: false }),
    ),
  );
  return data.map(toBalanceAdjustment);
}

export async function getBalanceAdjustment(
  db: SupabaseClient,
  id: string,
): Promise<BalanceAdjustment | null> {
  const { data, error } = await db
    .from("balance_adjustments")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toBalanceAdjustment(data);
}


// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toBalanceAdjustment(row: any): BalanceAdjustment {
  return {
    id: row.id,
    account: row.account,
    expectedFils: Number(row.expected_fils),
    actualFils: Number(row.actual_fils),
    diffFils: Number(row.diff_fils),
    note: row.note,
    occurredOn: row.occurred_on,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
