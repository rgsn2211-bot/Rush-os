import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { purchaseApproveSchema } from "@/lib/validators/inventory";
import { approvePurchase, rejectPurchase } from "@/services/purchases";
import {
  countImpactResponse,
  readCountImpactConfirmation,
} from "@/lib/count-impact-response";

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const { id } = await params;
  const body = await request.json();
  const parsed = purchaseApproveSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  await approvePurchase(db, id, parsed.data, authUser.id);
  return Response.json({ ok: true });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  await requireOwner(db);

  const { id } = await params;
  try {
    await rejectPurchase(db, id, readCountImpactConfirmation(request));
    return new Response(null, { status: 204 });
  } catch (err) {
    // An approved count was measured against a shelf that included this
    // delivery: answer with the counts so the owner can see what rejecting it
    // does before they confirm.
    const conflict = countImpactResponse(err);
    if (conflict) return conflict;
    const message = err instanceof Error ? err.message : "Reject failed";
    return Response.json({ error: message }, { status: 400 });
  }
}
