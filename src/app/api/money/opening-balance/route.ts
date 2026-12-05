import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { openingBalanceSchema } from "@/lib/validators/money";
import { setOpeningBalance, removeOpeningBalance } from "@/services/money";
import { firstValidationMessage } from "@/lib/validation-message";

export async function PUT(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = openingBalanceSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Invalid opening balance") },
      { status: 400 },
    );
  }

  try {
    const id = await setOpeningBalance(db, parsed.data, authUser.id);
    return Response.json({ success: true, id });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  const db = await createClient();
  await requireOwner(db);

  const id = request.nextUrl.searchParams.get("id");
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  try {
    await removeOpeningBalance(db, id);
    return Response.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Delete failed";
    return Response.json({ error: message }, { status: 400 });
  }
}
