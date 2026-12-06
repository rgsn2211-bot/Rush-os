import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { CashMovement } from "@/types/money";

export interface InsertCashMovementInput {
  direction: "in" | "out";
  reason: string;
  amountFils: number;
  method: string;
  occurredOn: string;
  affectsPl: boolean;
  account?: "register" | "bank";
  sourceType?: string;
  sourceId?: string;
  note?: string;
  createdBy: string;
}

export async function insertCashMovement(
  db: SupabaseClient,
  input: InsertCashMovementInput,
): Promise<CashMovement> {
  const { data, error } = await db
    .from("cash_movements")
    .insert({
      direction: input.direction,
      reason: input.reason,
      amount_fils: input.amountFils,
      method: input.method,
      occurred_on: input.occurredOn,
      affects_pl: input.affectsPl,
      account: input.account ?? "register",
      source_type: input.sourceType ?? null,
      source_id: input.sourceId ?? null,
      note: input.note ?? null,
      created_by: input.createdBy,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toCashMovement(data);
}

/**
 * Post both legs of a register-to-bank deposit in one database transaction.
 *
 * Goes through a plpgsql function, not two inserts, because two inserts can
 * half-apply: money out of the till and never into the bank. Returns the shared
 * transfer id both legs carry.
 */
export async function transferRegisterToBank(
  db: SupabaseClient,
  input: {
    amountFils: number;
    occurredOn: string;
    note?: string | null;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("transfer_register_to_bank", {
    p_amount_fils: input.amountFils,
    p_occurred_on: input.occurredOn,
    p_note: input.note ?? null,
    p_actor: input.actor,
  });

  if (error) throw error;
  return data as string;
}

/** One movement by id, or null when it does not exist. */
export async function getCashMovement(
  db: SupabaseClient,
  id: string,
): Promise<CashMovement | null> {
  const { data, error } = await db
    .from("cash_movements")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) throw error;
  return data ? toCashMovement(data) : null;
}

export async function listCashMovements(
  db: SupabaseClient,
): Promise<CashMovement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("*")
        .order("occurred_on", { ascending: false })
        .order("created_at", { ascending: false }),
    ),
  );
  return data.map(toCashMovement);
}

/** Movements the owner marked as affecting P&L, in [from, to). */
export async function listPlMovementsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<CashMovement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("*")
        .eq("affects_pl", true)
        .gte("occurred_on", fromInclusive)
        .lt("occurred_on", toExclusive),
    ),
  );
  return data.map(toCashMovement);
}

/**
 * Every cash movement in the window, both accounts, whatever posted it.
 *
 * `listPlMovementsBetween` takes only the ones flagged as affecting profit.
 * The profit-to-cash bridge needs the rest as well — the whole point is the
 * money that moved without touching the P&L.
 */
export async function listCashMovementsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<CashMovement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("*")
        .gte("occurred_on", fromInclusive)
        .lt("occurred_on", toExclusive),
    ),
  );
  return data.map(toCashMovement);
}

export async function deleteCashMovement(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("cash_movements").delete().eq("id", id);
  if (error) throw error;
}

/** Net of the cash log across all accounts: Σ money-in − Σ money-out, in fils. */
export async function getCashPosition(db: SupabaseClient): Promise<number> {
  return sumBalance(db);
}

/** Net cash in the register, in fils. */
export async function getRegisterBalance(db: SupabaseClient): Promise<number> {
  return sumBalance(db, "register");
}

/** Net money in the bank account, in fils. */
export async function getBankBalance(db: SupabaseClient): Promise<number> {
  return sumBalance(db, "bank");
}

/**
 * Net register cash from movements dated strictly before `date` (in − out).
 * This is the cash "carried over" into a day before that day's own sales and
 * cash-outs — the opening balance used by the EOD drawer reconciliation.
 */
export async function getRegisterBalanceBefore(
  db: SupabaseClient,
  date: string,
): Promise<number> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("direction, amount_fils")
        .eq("account", "register")
        .lt("occurred_on", date),
    ),
  );
  return data.reduce(
    (sum, r) =>
      sum +
      (r.direction === "in" ? Number(r.amount_fils) : -Number(r.amount_fils)),
    0,
  );
}

/**
 * Net balance of an account through `date` INCLUSIVE, in fils.
 *
 * What the books said that account held at the end of that day. A balance check
 * dated last week has to be measured against last week's figure, not today's —
 * measuring a backdated count against the all-time balance turns every movement
 * since into a fake discrepancy.
 */
export async function getBalanceAsOf(
  db: SupabaseClient,
  account: "register" | "bank",
  date: string,
): Promise<number> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("direction, amount_fils, id")
        .eq("account", account)
        .lte("occurred_on", date),
    ),
  );
  return data.reduce(
    (sum, r) =>
      sum +
      (r.direction === "in" ? Number(r.amount_fils) : -Number(r.amount_fils)),
    0,
  );
}

/**
 * One account's movements dated on `date`.
 *
 * Read in full rather than summed, because the drawer reconciliation needs to
 * know which source rows the ledger already carries — see
 * `computeExpectedDrawer`.
 */
export async function listAccountMovementsForDate(
  db: SupabaseClient,
  account: "register" | "bank",
  date: string,
): Promise<CashMovement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("*")
        .eq("account", account)
        .eq("occurred_on", date),
    ),
  );
  return data.map(toCashMovement);
}

/**
 * Sum money-in − money-out, optionally restricted to one account.
 *
 * Paged: the register and bank balances are the figures the owner reconciles
 * against reality, so a silently truncated sum here would be the worst kind of
 * wrong. `cash_movements` sits at ~445 rows today, below the 1,000 cap, so this
 * is not yet mis-reporting — but it would start to without warning.
 */
async function sumBalance(
  db: SupabaseClient,
  account?: "register" | "bank",
): Promise<number> {
  const data = await fetchAllPaged<DbRow>(() => {
    let query = db.from("cash_movements").select("direction, amount_fils, id");
    if (account) query = query.eq("account", account);
    return orderedById(query);
  });

  return data.reduce(
    (sum, r) =>
      sum +
      (r.direction === "in" ? Number(r.amount_fils) : -Number(r.amount_fils)),
    0,
  );
}

/** Find movements posted by a given source (for idempotency / reversal). */
export async function findCashMovementsBySource(
  db: SupabaseClient,
  sourceType: string,
  sourceId: string,
): Promise<CashMovement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("cash_movements")
        .select("*")
        .eq("source_type", sourceType)
        .eq("source_id", sourceId),
    ),
  );
  return data.map(toCashMovement);
}

/** Delete all movements posted by a given source (used when reversing). */
export async function deleteCashMovementsBySource(
  db: SupabaseClient,
  sourceType: string,
  sourceId: string,
): Promise<void> {
  const { error } = await db
    .from("cash_movements")
    .delete()
    .eq("source_type", sourceType)
    .eq("source_id", sourceId);
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toCashMovement(row: any): CashMovement {
  return {
    id: row.id,
    direction: row.direction,
    reason: row.reason,
    amountFils: Number(row.amount_fils),
    method: row.method,
    occurredOn: row.occurred_on,
    affectsPl: row.affects_pl,
    account: row.account ?? "register",
    sourceType: row.source_type ?? null,
    sourceId: row.source_id ?? null,
    clearedOn: row.cleared_on ?? null,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
