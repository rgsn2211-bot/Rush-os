import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { getAccountBalance } from "@/services/money";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Both account balances as the books stood at the end of a given day.
 *
 * The Adjust Balances form needs this: a count taken last Tuesday has to be
 * compared with Tuesday's figure, so the form refetches when the date changes
 * and shows the number the check will actually be measured against.
 */
export async function GET(request: NextRequest) {
  const db = await createClient();
  await requireOwner(db);

  const asOf = request.nextUrl.searchParams.get("date");
  if (asOf !== null && !DATE.test(asOf)) {
    return Response.json({ error: "Invalid date" }, { status: 400 });
  }

  const [registerFils, bankFils] = await Promise.all([
    getAccountBalance(db, "register", asOf ?? undefined),
    getAccountBalance(db, "bank", asOf ?? undefined),
  ]);

  return Response.json({ asOf, registerFils, bankFils });
}
