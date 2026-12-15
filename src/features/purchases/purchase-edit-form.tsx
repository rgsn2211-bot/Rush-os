"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type {
  InventoryItem,
  Supplier,
  Purchase,
  PurchaseItem,
} from "@/types/inventory";
import {
  formatFils,
  formatFilsRate,
  bhdRateToFils,
} from "@/lib/calculations/currency";
import { purchaseToBaseQty } from "@/lib/calculations/costing";
import { bahrainInstant, bahrainTimeOf, todayInBahrain } from "@/lib/dates";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { firstValidationMessage } from "@/lib/validation-message";
import {
  useCountImpactGuard,
  CountImpactNotice,
} from "@/features/inventory-count/count-impact-notice";

interface EditLine {
  inventoryItemId: string;
  name: string;
  purchaseUnit: string;
  baseUnit: string;
  unitsPerPurchase: number;
  basePerStock: number;
  purchaseQty: number;
  unitCostBhd: string;
  /** The goods really were free. A zero cost is otherwise refused. */
  freeOfCharge: boolean;
  expiryDate?: string;
}

interface Props {
  purchase: Purchase;
  items: PurchaseItem[];
  inventoryItems: InventoryItem[];
  suppliers: Supplier[];
}

/**
 * Edit an existing purchase. Reuses the receive-style layout, pre-filled from
 * the current record. Payment fields are hidden for 'ordered' purchases (they
 * are never paid). Saving reverses the old effects and re-applies the new ones.
 */
export function PurchaseEditForm({
  purchase,
  items,
  inventoryItems,
  suppliers,
}: Props) {
  const router = useRouter();
  const itemMap = new Map(inventoryItems.map((i) => [i.id, i]));

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const guard = useCountImpactGuard((raw) =>
    firstValidationMessage(raw, "Failed to save changes"),
  );

  const [supplierId, setSupplierId] = useState(purchase.supplierId ?? "");
  const [purchasedOn, setPurchasedOn] = useState(purchase.purchasedOn);
  /*
   * The recorded arrival time, shown as it is stored and NOT prefilled with
   * now. A delivery from before this field existed has no moment, and an edit
   * form that helpfully filled one in would turn "nobody recorded this" into a
   * fabricated fact the first time its price was corrected. Blank stays blank
   * until the owner types a time they actually know.
   */
  const [arrivedAtTime, setArrivedAtTime] = useState(
    bahrainTimeOf(purchase.effectiveAt),
  );
  const [isPaid, setIsPaid] = useState(purchase.isPaid);
  const [paidMethod, setPaidMethod] = useState<"cash" | "bank">(
    purchase.paidMethod ?? "cash",
  );
  const [dueDate, setDueDate] = useState(purchase.dueDate ?? "");
  /**
   * When the money actually left the account.
   *
   * Without it, marking a purchase paid dated the cash movement to the day the
   * goods arrived. Paying August's delivery in November is arrears, not an
   * August payment — the same conflation B2-5 removed from expenses, where it
   * put 865.000 BHD of November cash into August and September periods.
   */
  const [paidOn, setPaidOn] = useState(purchase.paidOn ?? todayInBahrain());
  const [showItemPicker, setShowItemPicker] = useState(false);
  const [lines, setLines] = useState<EditLine[]>(() =>
    items.map((pi) => {
      const item = itemMap.get(pi.inventoryItemId);
      return {
        inventoryItemId: pi.inventoryItemId,
        name: item?.name ?? "Item",
        purchaseUnit: item?.purchaseUnit ?? "unit",
        baseUnit: item?.baseUnit ?? "",
        unitsPerPurchase: item?.unitsPerPurchase ?? 1,
        basePerStock: item?.basePerStock ?? 1,
        purchaseQty: pi.purchaseQty,
        // A rate, so formatFilsRate — keeps sub-fil precision and avoids
        // float noise like "5.330000000000001".
        unitCostBhd: pi.unitCostFils > 0 ? formatFilsRate(pi.unitCostFils) : "",
        // An existing zero was already accepted, so keep it accepted rather
        // than blocking an unrelated edit on a line the owner is not changing.
        freeOfCharge: pi.unitCostFils === 0,
        expiryDate: pi.expiryDate ?? undefined,
      };
    }),
  );

  const canPay = purchase.status !== "ordered";

  function lineTotalFils(line: EditLine): number {
    if (line.freeOfCharge) return 0;
    return Math.round(line.purchaseQty * bhdRateToFils(Number(line.unitCostBhd) || 0));
  }
  const totalFils = lines.reduce((sum, l) => sum + lineTotalFils(l), 0);

  function addLine(item: InventoryItem) {
    if (lines.some((l) => l.inventoryItemId === item.id)) return;
    setLines([
      ...lines,
      {
        inventoryItemId: item.id,
        name: item.name,
        purchaseUnit: item.purchaseUnit,
        baseUnit: item.baseUnit,
        unitsPerPurchase: item.unitsPerPurchase,
        basePerStock: item.basePerStock,
        purchaseQty: 1,
        unitCostBhd: "",
        freeOfCharge: false,
      },
    ]);
    setShowItemPicker(false);
  }

  function updateLine(index: number, patch: Partial<EditLine>) {
    setLines(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  function removeLine(index: number) {
    setLines(lines.filter((_, i) => i !== index));
  }

  // The event is optional so the count-impact panel can re-submit the same
  // edit once the owner has confirmed it.
  async function handleSubmit(e?: React.FormEvent) {
    e?.preventDefault();
    setError(null);
    if (lines.length === 0) {
      setError("A purchase needs at least one item.");
      return;
    }
    setLoading(true);

    const body = {
      supplierId: supplierId || undefined,
      purchasedOn: purchasedOn || undefined,
      /*
       * Three distinct intentions, and the API reads all three:
       *   a time typed  -> record it;
       *   box cleared on a delivery that HAD one -> erase it (null);
       *   box blank on one that never had one -> say nothing (undefined), so
       *     an unrelated correction leaves the unknown moment unknown.
       */
      ...(arrivedAtTime && (purchasedOn || purchase.purchasedOn)
        ? {
            effectiveAt: bahrainInstant(
              // As above: an emptied date field leaves the stored date in
              // place, so the time is built against that rather than erased.
              purchasedOn || purchase.purchasedOn,
              arrivedAtTime,
            ),
          }
        : purchase.effectiveAt
          ? { effectiveAt: null }
          : {}),
      isPaid: canPay ? isPaid : false,
      paidMethod: canPay && isPaid ? paidMethod : undefined,
      paidOn: canPay && isPaid && paidOn ? paidOn : undefined,
      dueDate: canPay && !isPaid && dueDate ? dueDate : undefined,
      items: lines.map((l) => ({
        inventoryItemId: l.inventoryItemId,
        purchaseQty: l.purchaseQty,
        unitCostFils: l.freeOfCharge
          ? 0
          : bhdRateToFils(Number(l.unitCostBhd) || 0),
        freeOfCharge: l.freeOfCharge,
        expiryDate: l.expiryDate || undefined,
      })),
    };

    /*
     * Changing a PENDING delivery's quantities or its arrival date moves the
     * shelf an approved count was measured against. The guard shows which
     * counts before the edit goes through, and offers to re-run them after.
     */
    const outcome = await guard.attempt((confirmed) =>
      fetch(`/api/purchases/${purchase.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          confirmed ? { ...body, confirmCountImpact: true } : body,
        ),
      }),
    );
    setLoading(false);

    if (outcome === "failed") {
      setError(guard.error ?? "Failed to save changes");
      return;
    }
    if (outcome === "done") {
      router.push(`/owner/purchases/${purchase.id}`);
      router.refresh();
    }
  }

  const usedIds = new Set(lines.map((l) => l.inventoryItemId));
  const availableItems = inventoryItems.filter((i) => !usedIds.has(i.id));

  if (guard.phase !== "clear") {
    return (
      <CountImpactNotice
        guard={guard}
        actionLabel="Save the change"
        onConfirm={() => void handleSubmit()}
        onFinished={() => {
          router.push(`/owner/purchases/${purchase.id}`);
          router.refresh();
        }}
      />
    );
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="grid items-start gap-5 lg:grid-cols-[1.5fr_1fr]">
        <div className="flex flex-col gap-4">
          <Card>
            <CardContent>
              <h2 className="text-ink mb-4 text-base font-bold">
                Purchase details
              </h2>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <div>
                  <Label htmlFor="supplier">Supplier</Label>
                  <Select
                    id="supplier"
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                  >
                    <option value="">No supplier</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <Label htmlFor="purchasedOn">Purchase date</Label>
                  <Input
                    id="purchasedOn"
                    type="date"
                    value={purchasedOn}
                    onChange={(e) => setPurchasedOn(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="arrivedAtTime">Arrived at</Label>
                  <Input
                    id="arrivedAtTime"
                    type="time"
                    value={arrivedAtTime}
                    onChange={(e) => setArrivedAtTime(e.target.value)}
                  />
                  <p className="text-ink-3 mt-1 text-xs">
                    {purchase.effectiveAt
                      ? "Clear this to record that the time is not known."
                      : "Time not recorded. Fill it in only if you know it."}
                  </p>
                </div>
              </div>

              {canPay && (
                <>
                  <div className="border-line-2 mt-4 flex items-center justify-between border-t pt-4">
                    <div>
                      <div className="text-sm font-semibold">Paid</div>
                      <div className="text-ink-3 text-xs">
                        Turn off to track as a payable
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIsPaid(!isPaid)}
                      className={`h-6 w-11 rounded-full transition-colors ${isPaid ? "bg-navy" : "bg-line"}`}
                    >
                      <span
                        className={`block h-5 w-5 rounded-full bg-white shadow transition-transform ${isPaid ? "translate-x-[22px]" : "translate-x-0.5"}`}
                      />
                    </button>
                  </div>

                  {isPaid ? (
                    <div className="mt-3">
                      <Label>Paid from</Label>
                      <div className="flex gap-2">
                        {(["cash", "bank"] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setPaidMethod(m)}
                            className={`rounded-lg border px-4 py-2 text-sm font-semibold transition-colors ${
                              paidMethod === m
                                ? "border-navy bg-navy/5 text-navy"
                                : "border-line text-ink-3 hover:text-ink"
                            }`}
                          >
                            {m === "cash" ? "Cash (Register)" : "Bank"}
                          </button>
                        ))}
                      </div>
                      <div className="mt-3">
                        <Label htmlFor="paidOn">Money left the account on</Label>
                        <Input
                          id="paidOn"
                          type="date"
                          value={paidOn}
                          onChange={(e) => setPaidOn(e.target.value)}
                        />
                        <p className="text-ink-3 mt-1 text-xs">
                          The date the cash or transfer actually went out — not
                          the delivery date, if you paid later.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3">
                      <Label htmlFor="dueDate">Payment due date</Label>
                      <Input
                        id="dueDate"
                        type="date"
                        value={dueDate}
                        onChange={(e) => setDueDate(e.target.value)}
                      />
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>

          <Card className="p-0">
            <div className="border-line-2 flex items-center justify-between border-b px-5 py-4">
              <h2 className="text-base font-bold">Items</h2>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setShowItemPicker(!showItemPicker)}
              >
                + Add item
              </Button>
            </div>

            {showItemPicker && (
              <div className="bg-bg border-line-2 flex flex-wrap gap-2 border-b px-5 py-3">
                {availableItems.length === 0 ? (
                  <p className="text-ink-3 text-sm">
                    All items are already on this purchase.
                  </p>
                ) : (
                  availableItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => addLine(item)}
                      className="border-line text-navy cursor-pointer rounded-full border bg-white px-3 py-1.5 text-[13px] font-semibold hover:bg-gray-50"
                    >
                      + {item.name}
                    </button>
                  ))
                )}
              </div>
            )}

            {lines.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-line-2 border-b">
                      <th className="text-ink-3 px-5 py-2.5 text-left text-xs font-semibold uppercase">
                        Item
                      </th>
                      <th className="text-ink-3 px-3 py-2.5 text-right text-xs font-semibold uppercase">
                        Qty
                      </th>
                      <th className="text-ink-3 px-3 py-2.5 text-right text-xs font-semibold uppercase">
                        Cost / unit
                      </th>
                      <th className="text-ink-3 px-3 py-2.5 text-right text-xs font-semibold uppercase">
                        Base
                      </th>
                      <th className="text-ink-3 px-5 py-2.5 text-right text-xs font-semibold uppercase">
                        Line total
                      </th>
                      <th className="w-10 px-3" />
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((l, i) => {
                      const baseQty = purchaseToBaseQty(
                        l.purchaseQty,
                        l.unitsPerPurchase,
                        l.basePerStock,
                      );
                      return (
                        <tr
                          key={l.inventoryItemId}
                          className="border-line-2 border-b"
                        >
                          <td className="px-5 py-3">
                            <div className="font-semibold">{l.name}</div>
                            <div className="text-ink-3 text-xs">
                              per {l.purchaseUnit}
                            </div>
                          </td>
                          <td className="px-3 py-3 text-right">
                            <input
                              type="number"
                              min="0.001"
                              step="any"
                              value={l.purchaseQty}
                              onChange={(e) =>
                                updateLine(i, {
                                  purchaseQty: Number(e.target.value) || 0,
                                })
                              }
                              className="border-line focus:border-navy w-16 rounded-lg border px-2 py-1.5 text-right font-mono text-[13px] outline-none"
                            />
                          </td>
                          <td className="px-3 py-3 text-right">
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={l.freeOfCharge ? "" : l.unitCostBhd}
                              placeholder={l.freeOfCharge ? "free" : "0.000"}
                              disabled={l.freeOfCharge}
                              onChange={(e) =>
                                updateLine(i, { unitCostBhd: e.target.value })
                              }
                              className="border-line focus:border-navy w-20 rounded-lg border px-2 py-1.5 text-right font-mono text-[13px] outline-none disabled:bg-bg disabled:text-ink-3"
                            />
                            <label className="text-ink-3 mt-1 flex items-center justify-end gap-1 text-[11px]">
                              <input
                                type="checkbox"
                                checked={l.freeOfCharge}
                                onChange={(e) =>
                                  updateLine(i, {
                                    freeOfCharge: e.target.checked,
                                    unitCostBhd: e.target.checked
                                      ? ""
                                      : l.unitCostBhd,
                                  })
                                }
                              />
                              free
                            </label>
                          </td>
                          <td className="text-ink-2 px-3 py-3 text-right font-mono text-[13px]">
                            {baseQty} {l.baseUnit}
                          </td>
                          <td className="px-5 py-3 text-right font-mono font-semibold">
                            {formatFils(lineTotalFils(l))}
                          </td>
                          <td className="px-3 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => removeLine(i)}
                              className="text-ink-3 hover:text-rush-red text-lg"
                            >
                              &times;
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="text-ink-3 px-5 py-8 text-center text-sm">
                No items. Use &ldquo;Add item&rdquo; to add one.
              </div>
            )}

            <div className="bg-bg border-line-2 flex items-center justify-between border-t px-5 py-4">
              <span className="text-[14.5px] font-bold">Purchase total</span>
              <span className="font-mono text-base font-bold">
                {formatFils(totalFils)}{" "}
                <span className="text-ink-3 text-xs">BHD</span>
              </span>
            </div>
          </Card>
        </div>

        <Card className="lg:sticky lg:top-20">
          <CardContent>
            <h3 className="mb-2 text-[15px] font-bold">Save changes</h3>
            <p className="text-ink-3 mb-4 text-[13px] leading-relaxed">
              {purchase.status === "approved"
                ? "This purchase already landed stock. Saving re-applies the corrected quantities and costs to on-hand stock, average cost, and any payment."
                : "Update the details for this purchase."}
            </p>

            <div className="flex flex-col gap-2.5 text-sm">
              <div className="flex justify-between">
                <span className="text-ink-2">Items</span>
                <span className="font-semibold">{lines.length}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-2">Total</span>
                <span className="font-mono font-semibold">
                  {formatFils(totalFils)}
                </span>
              </div>
            </div>

            {error && (
              <div className="bg-rush-red-bg text-rush-red mt-4 rounded-lg px-3 py-2 text-sm">
                {error}
              </div>
            )}

            <Button type="submit" full size="lg" className="mt-5" disabled={loading}>
              {loading ? "Saving..." : "Save Changes"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              full
              className="mt-2"
              onClick={() => router.push(`/owner/purchases/${purchase.id}`)}
            >
              Cancel
            </Button>
          </CardContent>
        </Card>
      </div>
    </form>
  );
}
