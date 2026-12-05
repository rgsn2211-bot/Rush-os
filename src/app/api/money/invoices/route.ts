import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { firstValidationMessage } from "@/lib/validation-message";
import { platformInvoiceCreateSchema } from "@/lib/validators/money";
import {
  recordPlatformInvoice,
  removePlatformInvoice,
} from "@/services/money";

export async function POST(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = platformInvoiceCreateSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Check the invoice") },
      { status: 400 },
    );
  }

  try {
    const invoice = await recordPlatformInvoice(db, parsed.data, authUser.id);
    return Response.json(invoice, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  const db = await createClient();
  await requireOwner(db);

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  try {
    await removePlatformInvoice(db, id);
    return Response.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to delete";
    return Response.json({ error: message }, { status: 400 });
  }
}
