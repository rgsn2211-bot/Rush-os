import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { expensePaySchema } from "@/lib/validators/money";
import { payExpense } from "@/services/money";
import { firstValidationMessage } from "@/lib/validation-message";

/**
 * Mark an unpaid expense paid.
 *
 * A narrow endpoint rather than a PATCH of the whole expense: the client has no
 * business resending the lines to record that a bill was settled, and the
 * service carries the existing values through the same atomic update an edit
 * uses.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const authUser = await requireOwner(db);
  const { id } = await params;

  const body = await request.json();
  const parsed = expensePaySchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Invalid payment") },
      { status: 400 },
    );
  }

  try {
    await payExpense(db, id, parsed.data, authUser.id);
    return Response.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to pay";
    return Response.json({ error: message }, { status: 400 });
  }
}
