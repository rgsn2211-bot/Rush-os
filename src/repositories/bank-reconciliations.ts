import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, type DbRow } from "./paged";
import type { BankReconciliation } from "@/types/money";

/**
 * Account reconciliations: one sign-off per account per statement date.
 *
 * Completing one goes through a Postgres function because the clearing marks
 * and the sign-off are one operation. Split, a failure between them leaves a
 * sign-off whose cleared balance the movements do not support, and the next
 * reconciliation is measured against a half-finished one.
 */

export async function listBankReconciliations(
  db: SupabaseClient,
): Promise<BankReconciliation[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("bank_reconciliations")
      .select("*")
      .order("as_of", { ascending: false })
      .order("id", { ascending: true }),
  );
  return data.map(toBankReconciliation);
}

/** Mark the statement's movements cleared and record the sign-off. */
export async function completeBankReconciliation(
  db: SupabaseClient,
  input: {
    account: "register" | "bank";
    asOf: string;
    statementBalanceFils: number;
    clearMovementIds: string[];
    note: string | null;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("complete_bank_reconciliation", {
    p_account: input.account,
    p_as_of: input.asOf,
    p_statement_balance_fils: input.statementBalanceFils,
    p_clear_movement_ids: input.clearMovementIds,
    p_note: input.note,
    p_actor: input.actor,
  });
  if (error) throw error;
  return String(data);
}

/** Take a clearing mark back off one movement. */
export async function unclearCashMovement(
  db: SupabaseClient,
  movementId: string,
): Promise<void> {
  const { error } = await db.rpc("unclear_cash_movement", {
    p_movement_id: movementId,
  });
  if (error) throw error;
}

/**
 * Remove a sign-off. The clearing marks stay: they are facts about what the
 * bank showed, not property of the record that noted them down.
 */
export async function deleteBankReconciliation(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.rpc("delete_bank_reconciliation", { p_id: id });
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toBankReconciliation(row: any): BankReconciliation {
  return {
    id: row.id,
    account: row.account,
    asOf: row.as_of,
    statementBalanceFils: Number(row.statement_balance_fils),
    bookBalanceFils: Number(row.book_balance_fils),
    clearedBalanceFils: Number(row.cleared_balance_fils),
    unexplainedFils: Number(row.unexplained_fils),
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
