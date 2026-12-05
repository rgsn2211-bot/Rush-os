import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { capitalClassifySchema } from "@/lib/validators/money";
import { classifyMovementAsCapital } from "@/services/money";
import { firstValidationMessage } from "@/lib/validation-message";

/**
 * Label an already-recorded cash movement as the owner's own money.
 *
 * Moves nothing: the amount, date, account and direction are already in the
 * ledger and stay exactly as they are. Only the classification is added, and
 * deleting the resulting entry takes it off again.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const parsed = capitalClassifySchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Invalid note") },
      { status: 400 },
    );
  }

  try {
    const entryId = await classifyMovementAsCapital(
      db,
      id,
      parsed.data,
      authUser.id,
    );
    return Response.json({ success: true, id: entryId });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to classify";
    return Response.json({ error: message }, { status: 400 });
  }
}
