import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { periodLockSchema } from "@/lib/validators/money";
import { closePeriod } from "@/services/money";
import { firstValidationMessage } from "@/lib/validation-message";

export async function POST(request: NextRequest) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const body = await request.json();
  const parsed = periodLockSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: firstValidationMessage(parsed.error, "Invalid date") },
      { status: 400 },
    );
  }

  try {
    const id = await closePeriod(db, parsed.data, authUser.id);
    return Response.json({ success: true, id });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save";
    return Response.json({ error: message }, { status: 400 });
  }
}
