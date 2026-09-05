import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireRoleApi } from "@/lib/auth";
import { recostRequestSchema } from "@/lib/validators/inventory";
import { recostItemFrom } from "@/services/inventory-recost";

/**
 * Re-cost one item's history from a date forward.
 *
 * Owner only — it rewrites recorded COGS, which moves past reports. The POS
 * manager maintains the catalog but never touches financial history.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const auth = await requireRoleApi(db, ["owner"]);
  if (auth instanceof Response) return auth;

  const { id } = await params;
  const body = await request.json();
  const parsed = recostRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const result = await recostItemFrom(db, id, parsed.data.fromDate, {
    triggeredBy: auth.id,
    triggerSource: "owner",
    force: parsed.data.force,
  });

  return Response.json(result);
}
