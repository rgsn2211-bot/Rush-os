import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import {
  inventoryCountReviewSchema,
  inventoryCountEditSchema,
} from "@/lib/validators/inventory-count";
import {
  reviewCount,
  editCount,
  reconcileCount,
  voidApprovedCount,
  deleteCountAsOwner,
  COUNT_PREVIEW_STALE,
  COUNT_ALREADY_REVIEWED,
} from "@/services/inventory-count";

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const { id } = await params;
  const body = await request.json();
  const parsed = inventoryCountReviewSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  try {
    if (parsed.data.action === "void") {
      await voidApprovedCount(db, id, authUser.id);
    } else if (parsed.data.action === "rerun") {
      /*
       * A re-run carrying no same-day answer reads back the one already saved,
       * so both re-run buttons book the same figures. `forgetSavedOrderFor`
       * withdraws a saved answer in the same transaction, which is how a
       * corrected arrival time is allowed to take over from a judgement made
       * when nothing could settle the order.
       */
      await reconcileCount(db, id, authUser.id, {
        receivedAfterCount: parsed.data.receivedAfterCount,
        forgetSavedOrderFor: parsed.data.forgetSavedOrderFor,
      });
    } else {
      await reviewCount(db, id, parsed.data.action, authUser.id, {
        receivedAfterCount: parsed.data.receivedAfterCount,
        forgetSavedOrderFor: parsed.data.forgetSavedOrderFor,
        fingerprint: parsed.data.fingerprint,
      });
    }
    return Response.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Review failed";
    // A stale preview is a conflict, not a bad request: the page's remedy is to
    // reload the figures, so it needs to tell the two apart. A count someone
    // else has already reviewed is the same kind of answer — the approval was
    // refused because the world moved, not because the request was wrong.
    const status =
      message === COUNT_PREVIEW_STALE || message === COUNT_ALREADY_REVIEWED
        ? 409
        : 400;
    return Response.json({ error: message }, { status });
  }
}

/**
 * Owner corrects a count — pending or already approved. Editing an approved
 * count re-runs the reconciliation so stock follows the corrected numbers, and
 * re-dates its loss to the chosen business date.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const { id } = await params;
  const body = await request.json();
  const parsed = inventoryCountEditSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  try {
    await editCount(db, id, parsed.data, authUser.id);
    return Response.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Edit failed";
    return Response.json({ error: message }, { status: 400 });
  }
}

/**
 * Owner removes the count record while KEEPING the stock adjustment it made
 * (mis-entered counts the owner already used to fix stock).
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const db = await createClient();
  const authUser = await requireOwner(db);

  const { id } = await params;
  try {
    await deleteCountAsOwner(db, id, authUser.id);
    return new Response(null, { status: 204 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Delete failed";
    return Response.json({ error: message }, { status: 400 });
  }
}
