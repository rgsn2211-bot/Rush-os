import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { previewCount } from "@/services/inventory-count";

/**
 * What approving this count would do, recomputed now.
 *
 * The review page loads a preview server-side, but the owner can change the one
 * input that is a judgement rather than a fact — whether a delivery dated on the
 * count's own day was already on the shelf when it was counted — so the figures
 * have to be recomputable without approving anything. Read-only.
 *
 * `receivedAfterCount` and `forgetSavedOrderFor` are comma-separated lists of
 * purchase ids. Both are read-only here: `previewCount` never sets
 * `saveSameDayAnswer`, so looking at the figures a withdrawal would produce
 * does not withdraw anything.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  await requireOwner(db);

  const { id } = await params;

  /*
   * An absent parameter and an empty one mean different things, so the test is
   * on null rather than on falsiness. Absent is "the owner has not answered",
   * which falls through to a saved answer, then the recorded times, then the
   * documented default; empty is "the owner says none of them arrived after",
   * which must not be read as silence or unticking the last box would snap
   * back to the answer it just contradicted.
   */
  const ids = (raw: string | null): string[] | undefined =>
    raw === null
      ? undefined
      : raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

  const sp = request.nextUrl.searchParams;
  const receivedAfterCount = ids(sp.get("receivedAfterCount"));
  const forgetSavedOrderFor = ids(sp.get("forgetSavedOrderFor"));

  try {
    const preview = await previewCount(db, id, {
      receivedAfterCount,
      forgetSavedOrderFor,
    });
    return Response.json(preview);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Preview failed";
    return Response.json({ error: message }, { status: 400 });
  }
}
