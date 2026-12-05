import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { removeSettlement } from "@/services/money";

// PATCH lived here and confirmed a settlement received. No screen ever called
// it; money is recorded through the payment ledger, which now retires the days
// it paid for. See the note in src/services/money.ts.

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  await requireOwner(db);
  const { id } = await params;

  try {
    await removeSettlement(db, id);
    return Response.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Delete failed";
    return Response.json({ error: message }, { status: 400 });
  }
}
