import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import { insertIdempotent } from "./idempotent";
import type { Expense, ExpenseLine, ExpenseWithLines } from "@/types/money";

export interface InsertExpenseInput {
  recognisedOn: string;
  dueOn?: string | null;
  paidOn?: string | null;
  method: string;
  account: "register" | "bank";
  note?: string;
  reference?: string | null;
  /**
   * One submission attempt. A repeat of the same key returns the expense the
   * first attempt created, without posting a second cash movement.
   */
  idempotencyKey?: string | null;
  totalFils: number;
  createdBy: string;
  lines: { category: string; amountFils: number; description?: string }[];
}

export async function insertExpense(
  db: SupabaseClient,
  input: InsertExpenseInput,
): Promise<{ record: ExpenseWithLines; replayed: boolean }> {
  const { record: expense, replayed } = await insertIdempotent(
    db,
    "expenses",
    {
      recognised_on: input.recognisedOn,
      due_on: input.dueOn ?? null,
      paid_on: input.paidOn ?? null,
      method: input.method,
      account: input.account,
      note: input.note ?? null,
      reference: input.reference ?? null,
      total_fils: input.totalFils,
      created_by: input.createdBy,
    },
    input.idempotencyKey,
    (row) => row,
  );

  // A replay already has its lines and its movement. Inserting the lines again
  // would duplicate them under the same expense.
  if (replayed) {
    const existing = await getExpense(db, expense.id as string);
    if (!existing) throw new Error("Expense vanished after a replayed insert");
    return { record: existing, replayed: true };
  }

  const { data: lines, error: lineErr } = await db
    .from("expense_lines")
    .insert(
      input.lines.map((l) => ({
        expense_id: expense.id,
        category: l.category,
        amount_fils: l.amountFils,
        description: l.description ?? null,
      })),
    )
    .select("*");

  if (lineErr) throw lineErr;

  return {
    record: { ...toExpense(expense), lines: lines.map(toExpenseLine) },
    replayed: false,
  };
}

export interface UpdateExpenseInput {
  recognisedOn: string;
  dueOn?: string | null;
  paidOn?: string | null;
  method: string;
  account: "register" | "bank";
  note?: string;
  totalFils: number;
  movementReason: string;
  lines: { category: string; amountFils: number; description?: string }[];
  actor: string;
}

/**
 * Edit an expense and rebuild the cash movement it posted, atomically.
 *
 * This goes through a Postgres function rather than a chain of PostgREST calls
 * because the four writes involved (the expense, its lines, the old movement,
 * the new one) must not half-apply. Proved in `supabase/tests/expense_edit.sql`:
 * the same mid-operation failure run as separate statements leaves a 50.000 BHD
 * expense with no lines and its money on the wrong account, while inside the
 * function nothing moves at all.
 *
 * The function is SECURITY INVOKER, so RLS still decides who may do this.
 */
export async function updateExpenseWithMovement(
  db: SupabaseClient,
  id: string,
  input: UpdateExpenseInput,
): Promise<void> {
  const { error } = await db.rpc("update_expense_with_movement", {
    p_expense_id: id,
    p_recognised_on: input.recognisedOn,
    p_due_on: input.dueOn ?? null,
    p_paid_on: input.paidOn ?? null,
    p_method: input.method,
    p_account: input.account,
    p_note: input.note ?? null,
    p_total_fils: input.totalFils,
    p_lines: input.lines.map((l) => ({
      category: l.category,
      amount_fils: l.amountFils,
      description: l.description ?? null,
    })),
    p_movement_reason: input.movementReason,
    p_actor: input.actor,
  });

  if (error) throw error;
}

export async function getExpense(
  db: SupabaseClient,
  id: string,
): Promise<ExpenseWithLines | null> {
  const { data: expense, error } = await db
    .from("expenses")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!expense) return null;

  const lines = await fetchAllPaged<DbRow>(() =>
    orderedById(db.from("expense_lines").select("*").eq("expense_id", id)),
  );
  return { ...toExpense(expense), lines: lines.map(toExpenseLine) };
}

export async function listExpenses(
  db: SupabaseClient,
): Promise<ExpenseWithLines[]> {
  const expenses = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("expenses")
        .select("*")
        .order("recognised_on", { ascending: false }),
    ),
  );
  if (expenses.length === 0) return [];

  const ids = expenses.map((e) => e.id);
  const lines = await fetchAllPaged<DbRow>(() =>
    orderedById(db.from("expense_lines").select("*").in("expense_id", ids)),
  );

  const byExpense = new Map<string, ExpenseLine[]>();
  for (const l of lines) {
    const line = toExpenseLine(l);
    const arr = byExpense.get(line.expenseId) ?? [];
    arr.push(line);
    byExpense.set(line.expenseId, arr);
  }

  return expenses.map((e) => ({
    ...toExpense(e),
    lines: byExpense.get(e.id) ?? [],
  }));
}

/**
 * Expenses with no `paid_on`: recognised as a cost, but no money has moved.
 *
 * Lines are deliberately not fetched. This feeds accounts payable, which needs
 * what is owed and when — not the category breakdown — and an unpaid bill does
 * not become more owed for having three lines.
 */
export async function listUnpaidExpenses(
  db: SupabaseClient,
): Promise<Expense[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("expenses")
        .select("*")
        .is("paid_on", null)
        .order("due_on", { ascending: true, nullsFirst: false }),
    ),
  );
  return data.map(toExpense);
}

/**
 * Delete an expense, its lines and its cash movement in one transaction, after
 * recording a final snapshot in `expense_edits`.
 *
 * Was two PostgREST deletes with no record kept: the movement could go while
 * the expense stayed, and the expense's whole edit history was cascaded away
 * with it.
 */
export async function deleteExpenseWithAudit(
  db: SupabaseClient,
  id: string,
  actor: string,
): Promise<void> {
  const { error } = await db.rpc("delete_expense_with_audit", {
    p_expense_id: id,
    p_actor: actor,
  });
  if (error) throw error;
}

/** Expenses (with their lines) spent within [from, to) (ISO date strings). */
export async function listExpensesBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<ExpenseWithLines[]> {
  const expenses = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("expenses")
        .select("*")
        .gte("recognised_on", fromInclusive)
        .lt("recognised_on", toExclusive),
    ),
  );
  if (expenses.length === 0) return [];

  const ids = expenses.map((e) => e.id);
  const lines = await fetchAllPaged<DbRow>(() =>
    orderedById(db.from("expense_lines").select("*").in("expense_id", ids)),
  );

  const byExpense = new Map<string, ExpenseLine[]>();
  for (const l of lines) {
    const line = toExpenseLine(l);
    const arr = byExpense.get(line.expenseId) ?? [];
    arr.push(line);
    byExpense.set(line.expenseId, arr);
  }

  return expenses.map((e) => ({
    ...toExpense(e),
    lines: byExpense.get(e.id) ?? [],
  }));
}

/** Sum of expense totals within [from, to) (ISO date strings). */
export async function sumExpensesBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<number> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("expenses")
        .select("total_fils")
        .gte("recognised_on", fromInclusive)
        .lt("recognised_on", toExclusive),
    ),
  );
  return data.reduce((sum, r) => sum + Number(r.total_fils), 0);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toExpense(row: any): Expense {
  return {
    id: row.id,
    recognisedOn: row.recognised_on,
    dueOn: row.due_on ?? null,
    paidOn: row.paid_on ?? null,
    method: row.method,
    account: row.account ?? "register",
    note: row.note,
    receiptPath: row.receipt_path,
    totalFils: Number(row.total_fils),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toExpenseLine(row: any): ExpenseLine {
  return {
    id: row.id,
    expenseId: row.expense_id,
    category: row.category,
    amountFils: Number(row.amount_fils),
    description: row.description,
    createdAt: row.created_at,
  };
}
