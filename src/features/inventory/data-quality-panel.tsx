import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import type { InventoryDataQuality } from "@/lib/calculations/data-quality";
import { Card } from "@/components/ui/card";

/**
 * Faults in the item records themselves, which make every other figure on this
 * page quietly wrong.
 *
 * Nothing here is corrected automatically. Merging two category spellings or
 * filling in a missing cost is a decision about the shop's own data, and a
 * wrong guess would propagate into COGS, margins and the Profit report
 * everywhere.
 */
export function DataQualityPanel({
  quality,
}: {
  quality: InventoryDataQuality;
}) {
  if (quality.clean) return null;

  return (
    <Card className="p-0">
      <div className="flex items-start gap-3 border-b border-amber-200 bg-amber-50 px-5 py-4">
        <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-600" />
        <div>
          <h2 className="text-base font-bold">Worth tidying in your items</h2>
          <p className="text-ink-2 mt-1 text-sm">
            None of this is broken, and nothing here has been changed for you.
            Each one makes a figure on this page or on the Profit report read
            lower or higher than it is.
          </p>
        </div>
      </div>

      {quality.zeroCostInRecipes.length > 0 && (
        <div className="border-line-2 border-b px-5 py-4">
          <h3 className="text-sm font-semibold">
            {quality.zeroCostInRecipes.length} item
            {quality.zeroCostInRecipes.length === 1 ? "" : "s"} cost nothing but
            {quality.zeroCostInRecipes.length === 1 ? " is" : " are"} used in
            recipes
          </h3>
          <p className="text-ink-3 mt-0.5 text-xs">
            An item with no cost adds nothing to the products that use it, so
            those products look cheaper to make — and more profitable — than
            they are. Usually it was received at zero value.
          </p>
          <div className="divide-line-2 mt-3 flex flex-col divide-y">
            {quality.zeroCostInRecipes.map((i) => (
              <div
                key={i.id}
                className="flex items-center justify-between gap-3 py-2"
              >
                <Link
                  href={`/owner/inventory/${i.id}`}
                  className="text-sm font-medium hover:underline"
                >
                  {i.name}
                </Link>
                <span className="text-ink-3 text-xs">
                  {i.category ?? "no category"} · in {i.recipeCount} recipe
                  {i.recipeCount === 1 ? "" : "s"}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {quality.categoryClashes.length > 0 && (
        <div className="border-line-2 border-b px-5 py-4 last:border-b-0">
          <h3 className="text-sm font-semibold">
            {quality.categoryClashes.length} categor
            {quality.categoryClashes.length === 1 ? "y is" : "ies are"} spelt
            more than one way
          </h3>
          <p className="text-ink-3 mt-0.5 text-xs">
            Each spelling counts as a separate category, so any total you read
            per category is split between them. Pick one spelling and set it on
            the items using the other.
          </p>
          <div className="mt-3 flex flex-col gap-2.5">
            {quality.categoryClashes.map((clash) => (
              <div
                key={clash.variants.map((v) => v.category).join("|")}
                className="bg-bg flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-3 py-2"
              >
                {clash.variants.map((v, idx) => (
                  <span key={v.category} className="text-sm">
                    {idx > 0 && <span className="text-ink-3 mr-2">vs</span>}
                    <span className="font-medium">{v.category}</span>
                    <span className="text-ink-3 text-xs">
                      {" "}
                      ({v.itemCount} item{v.itemCount === 1 ? "" : "s"},{" "}
                      {v.inRecipeCount} in recipes)
                    </span>
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {quality.uncategorised.length > 0 && (
        <div className="px-5 py-4">
          <h3 className="text-sm font-semibold">
            {quality.uncategorised.length} item
            {quality.uncategorised.length === 1 ? "" : "s"} with no category
          </h3>
          <p className="text-ink-3 mt-0.5 text-xs">
            These fall out of every per-category total.
          </p>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
            {quality.uncategorised.map((i) => (
              <Link
                key={i.id}
                href={`/owner/inventory/${i.id}`}
                className="text-sm hover:underline"
              >
                {i.name}
              </Link>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
