import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import {
  restatementApplySchema,
  restatementPreviewSchema,
  restatementReverseSchema,
} from "@/lib/validators/reports";
import {
  applyRestatement,
  previewRestatement,
  reverseRestatement,
} from "@/services/cost-restatement";
import { firstValidationMessage } from "@/lib/validation-message";

/**
 * What a restatement would do — per month, per product, and in total.
 *
 * A POST rather than a GET because it takes a body and is the step before
 * applying; it writes nothing. The preview is deliberately not stored: a saved
 * one goes stale the moment anything is imported into the period, and the owner
 * would then approve figures that no longer describe what would happen.
 */
export async function POST(request: NextRequest) {
  const db = await createClient();
  await requireOwner(db);

  const body = await request.json();
  const parsed = restatementPreviewSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Check the figures") },
      { status: 400 },
    );
  }

  try {
    return Response.json(await previewRestatement(db, parsed.data));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Preview failed";
    return Response.json({ error: message }, { status: 400 });
  }
}

/** Apply it. One transaction; see `apply_cost_restatement`. */
export async function PUT(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = restatementApplySchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Check the figures") },
      { status: 400 },
    );
  }

  try {
    const id = await applyRestatement(db, parsed.data, authUser.id);
    return Response.json({ id }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not apply";
    return Response.json({ error: message }, { status: 400 });
  }
}

/** Reverse one. Every row it touched is re-derived from the rule. */
export async function DELETE(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = restatementReverseSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: "Which restatement?" }, { status: 400 });
  }

  try {
    await reverseRestatement(db, parsed.data.restatementId, authUser.id);
    return Response.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not reverse";
    return Response.json({ error: message }, { status: 400 });
  }
}
