import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { resolvePeriod } from "@/lib/dates";
import { firstValidationMessage } from "@/lib/validation-message";
import { deliveryRecomputeSchema } from "@/lib/validators/delivery";
import {
  previewCommissionRecompute,
  applyCommissionRecompute,
  reverseRecompute,
} from "@/services/delivery";

/** Preview. Writes nothing; the figures are recomputed from the ledger. */
export async function POST(request: NextRequest) {
  const db = await createClient();
  await requireOwner(db);

  const body = await request.json();
  const parsed = deliveryRecomputeSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Check the figures") },
      { status: 400 },
    );
  }

  try {
    const preview = await previewCommissionRecompute(
      db,
      parsed.data.platformId,
      resolvePeriod(parsed.data.periodFrom, parsed.data.periodTo),
    );
    return Response.json(preview);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to preview";
    return Response.json({ error: message }, { status: 400 });
  }
}

/** Apply. One transaction, with a before/after row per day it moves. */
export async function PUT(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = deliveryRecomputeSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Check the figures") },
      { status: 400 },
    );
  }

  try {
    const id = await applyCommissionRecompute(db, parsed.data, authUser.id);
    return Response.json({ id }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to apply";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  try {
    const rows = await reverseRecompute(db, id, authUser.id);
    return Response.json({ rows });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to reverse";
    return Response.json({ error: message }, { status: 400 });
  }
}
