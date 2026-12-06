import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type {
  ComplimentaryLog,
  ComplimentaryLogWithSubmitter,
} from "@/types/pos";
import { bahrainDayRange, bahrainPeriodRange } from "@/lib/dates";

export interface InsertComplimentaryLogInput {
  description: string;
  amountFils: number;
  reason: string;
  notes?: string;
  productId?: string;
  createdBy: string;
}

export async function insertComplimentaryLog(
  db: SupabaseClient,
  input: InsertComplimentaryLogInput,
): Promise<ComplimentaryLog> {
  const { data, error } = await db
    .from("complimentary_logs")
    .insert({
      description: input.description,
      amount_fils: input.amountFils,
      reason: input.reason,
      notes: input.notes ?? null,
      product_id: input.productId ?? null,
      created_by: input.createdBy,
      status: "needs_review",
    })
    .select("*")
    .single();

  if (error) throw error;
  return toComplimentaryLog(data);
}

export async function listComplimentaryLogs(
  db: SupabaseClient,
): Promise<ComplimentaryLogWithSubmitter[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("complimentary_logs")
        .select("*")
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );

  const logs = data.map(toComplimentaryLog);
  const creatorIds = [
    ...new Set(logs.map((l) => l.createdBy).filter(Boolean)),
  ] as string[];

  let nameMap = new Map<string, string>();
  if (creatorIds.length > 0) {
    const profiles = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db.from("profiles").select("id, display_name").in("id", creatorIds),
      ),
    );
    if (profiles) {
      nameMap = new Map(profiles.map((p) => [p.id, p.display_name]));
    }
  }

  return logs.map((l) => ({
    ...l,
    submitterName: (l.createdBy && nameMap.get(l.createdBy)) ?? null,
  }));
}

export async function listPendingComplimentaryLogs(
  db: SupabaseClient,
): Promise<ComplimentaryLogWithSubmitter[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("complimentary_logs")
        .select("*")
        .eq("status", "needs_review")
        .order("created_at", { ascending: false }),
    ),
  );

  const logs = data.map(toComplimentaryLog);
  const creatorIds = [
    ...new Set(logs.map((l) => l.createdBy).filter(Boolean)),
  ] as string[];

  let nameMap = new Map<string, string>();
  if (creatorIds.length > 0) {
    const profiles = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db.from("profiles").select("id, display_name").in("id", creatorIds),
      ),
    );
    if (profiles) {
      nameMap = new Map(profiles.map((p) => [p.id, p.display_name]));
    }
  }

  return logs.map((l) => ({
    ...l,
    submitterName: (l.createdBy && nameMap.get(l.createdBy)) ?? null,
  }));
}

/** Non-voided complimentary logs that occurred on a given date, with names. */
export async function listComplimentaryLogsForDate(
  db: SupabaseClient,
  date: string,
): Promise<ComplimentaryLogWithSubmitter[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("complimentary_logs")
        .select("*")
        .gte("occurred_at", bahrainDayRange(date).startInclusive)
        .lt("occurred_at", bahrainDayRange(date).endExclusive)
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );

  const logs = data.map(toComplimentaryLog);
  const creatorIds = [
    ...new Set(logs.map((l) => l.createdBy).filter(Boolean)),
  ] as string[];

  let nameMap = new Map<string, string>();
  if (creatorIds.length > 0) {
    const profiles = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db.from("profiles").select("id, display_name").in("id", creatorIds),
      ),
    );
    if (profiles) {
      nameMap = new Map(profiles.map((p) => [p.id, p.display_name]));
    }
  }

  return logs.map((l) => ({
    ...l,
    submitterName: (l.createdBy && nameMap.get(l.createdBy)) ?? null,
  }));
}

export async function listWorkerTodayLogs(
  db: SupabaseClient,
  userId: string,
): Promise<ComplimentaryLog[]> {
  const today = new Date().toISOString().split("T")[0];
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("complimentary_logs")
        .select("*")
        .eq("created_by", userId)
        .gte("occurred_at", bahrainDayRange(today).startInclusive)
        .lt("occurred_at", bahrainDayRange(today).endExclusive)
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );
  return data.map(toComplimentaryLog);
}

export async function getComplimentaryLog(
  db: SupabaseClient,
  id: string,
): Promise<ComplimentaryLog | null> {
  const { data, error } = await db
    .from("complimentary_logs")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toComplimentaryLog(data);
}

export async function updateComplimentaryStatus(
  db: SupabaseClient,
  id: string,
  status: string,
  reviewedBy: string,
  costFils?: number,
): Promise<void> {
  const updates: Record<string, unknown> = {
    status,
    reviewed_by: reviewedBy,
    reviewed_at: new Date().toISOString(),
  };
  if (costFils !== undefined) updates.cost_fils = costFils;

  const { error } = await db
    .from("complimentary_logs")
    .update(updates)
    .eq("id", id);

  if (error) throw error;
}

/**
 * Approved logs whose occurred_at falls in [fromInclusive, toExclusive) days.
 *
 * Bahrain days, not UTC ones. This feeds the complimentary cost shown inside
 * COGS on the Profit report, so a window shifted by three hours would move an
 * after-midnight giveaway into the previous month at a month boundary.
 */
export async function listApprovedComplimentaryBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<ComplimentaryLog[]> {
  const range = bahrainPeriodRange({ fromInclusive, toExclusive });
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("complimentary_logs")
        .select("*")
        .eq("status", "approved")
        .gte("occurred_at", range.startInclusive)
        .lt("occurred_at", range.endExclusive),
    ),
  );
  return data.map(toComplimentaryLog);
}

export async function deleteComplimentaryLog(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("complimentary_logs").delete().eq("id", id);

  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toComplimentaryLog(row: any): ComplimentaryLog {
  return {
    id: row.id,
    description: row.description,
    amountFils: Number(row.amount_fils),
    costFils: Number(row.cost_fils ?? 0),
    reason: row.reason,
    notes: row.notes,
    productId: row.product_id,
    occurredAt: row.occurred_at,
    status: row.status,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
