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
 * `receivedAfterCount` is a comma-separated list of purchase ids.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  await requireOwner(db);

  const { id } = await params;
  const raw = request.nextUrl.searchParams.get("receivedAfterCount");
  const receivedAfterCount = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  try {
    const preview = await previewCount(db, id, { receivedAfterCount });
    return Response.json(preview);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Preview failed";
    return Response.json({ error: message }, { status: 400 });
  }
}
