import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireRoleApi } from "@/lib/auth";
import { removeCogsAdjustment } from "@/services/cogs-adjustments";

/** Deleting an adjustment reverses it exactly — nothing else has to change. */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const auth = await requireRoleApi(db, ["owner"]);
  if (auth instanceof Response) return auth;

  const { id } = await params;
  await removeCogsAdjustment(db, id);
  return new Response(null, { status: 204 });
}
