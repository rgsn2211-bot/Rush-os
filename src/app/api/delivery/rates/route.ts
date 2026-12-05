import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { firstValidationMessage } from "@/lib/validation-message";
import { deliveryRateCreateSchema } from "@/lib/validators/delivery";
import { addPlatformRate, removePlatformRate } from "@/services/delivery";

/** Record a rate change. Does not re-accrue anything — that is the recompute. */
export async function POST(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = deliveryRateCreateSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Check the figures") },
      { status: 400 },
    );
  }

  try {
    const rate = await addPlatformRate(db, parsed.data, authUser.id);
    return Response.json(rate, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  const db = await createClient();
  await requireOwner(db);

  const { searchParams } = new URL(request.url);
  const platformId = searchParams.get("platformId");
  const rateId = searchParams.get("rateId");
  if (!platformId || !rateId) {
    return Response.json(
      { error: "platformId and rateId are required" },
      { status: 400 },
    );
  }

  try {
    await removePlatformRate(db, platformId, rateId);
    return Response.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to delete";
    return Response.json({ error: message }, { status: 400 });
  }
}
