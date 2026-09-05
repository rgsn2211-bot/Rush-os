import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireRoleApi } from "@/lib/auth";
import { cogsAdjustmentSchema } from "@/lib/validators/inventory";
import { recordCogsAdjustment } from "@/services/cogs-adjustments";

/**
 * Owner only. A COGS adjustment moves reported profit, so it is not something
 * the POS manager (who maintains the catalog) may record.
 */
export async function POST(request: NextRequest) {
  const db = await createClient();
  const auth = await requireRoleApi(db, ["owner"]);
  if (auth instanceof Response) return auth;

  const body = await request.json();
  const parsed = cogsAdjustmentSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const adjustment = await recordCogsAdjustment(db, parsed.data, auth.id);
  return Response.json(adjustment, { status: 201 });
}
