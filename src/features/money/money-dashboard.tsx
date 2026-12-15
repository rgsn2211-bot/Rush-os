"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type {
  MoneySummary,
  ExpenseWithLines,
  CashMovement,
  SettlementLedger,
  CashFlowProjection,
  RecurringCost,
  PayableAgeing,
  CapitalPosition,
  OwnerCapitalEntry,
  PeriodLockState,
} from "@/types/money";
import type { PurchaseRow } from "@/features/money/types";
import { formatFils } from "@/lib/calculations/currency";
import { PAYMENT_METHODS } from "@/types/money";
import { PayablesView } from "@/features/money/payables-view";
import { CapitalPanel } from "@/features/money/capital-panel";
import { PageHeader } from "@/components/ui/page-header";
import { MetricCard } from "@/components/ui/metric-card";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { ExpenseForm } from "@/features/money/expense-form";
import { CashMovementForm } from "@/features/money/cash-movement-form";
import { TransferForm } from "@/features/money/transfer-form";
import { SettlementForm } from "@/features/money/settlement-form";
import { CashFlowView } from "@/features/money/cash-flow-view";
import { RecurringForm } from "@/features/money/recurring-form";
import { UpcomingView } from "@/features/money/upcoming-view";
import {
  Receipt,
  Banknote,
  ArrowDownLeft,
  ArrowUpRight,
  Plus,
  Trash2,
  Pencil,
} from "lucide-react";

interface Props {
  summary: MoneySummary;
  expenses: ExpenseWithLines[];
  cashMovements: CashMovement[];
  purchases: PurchaseRow[];
  payablesAgeing: PayableAgeing;
  ledgers: SettlementLedger[];
  /** Rendered on the tabs whose figures are period-scoped. */
  periodPicker: ReactNode;
  projection: CashFlowProjection;
  recurringCosts: RecurringCost[];
  capital: {
    position: CapitalPosition;
    entries: OwnerCapitalEntry[];
    unclassified: CashMovement[];
    fundingGapFils: number;
  };
  lock: PeriodLockState;
}

type Tab = "overview" | "cashflow" | "moneyout" | "cashlog" | "upcoming";
type MoneyOutSub = "purchases" | "expenses" | "payables";
type FormKind =
  | "expense"
  | "movement"
  | "transfer"
  | "settlement"
  | "recurring"
  | null;

const TABS: { v: Tab; label: string }[] = [
  { v: "overview", label: "Overview" },
  { v: "cashflow", label: "Cash Flow" },
  { v: "moneyout", label: "Money Out" },
  { v: "cashlog", label: "Cash Log" },
  { v: "upcoming", label: "Upcoming Costs" },
];

export function MoneyDashboard({
  summary,
  expenses,
  cashMovements,
  purchases,
  payablesAgeing,
  ledgers,
  projection,
  recurringCosts,
  capital,
  lock,
  periodPicker,
}: Props) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("overview");
  const [form, setForm] = useState<FormKind>(null);
  // Set when the owner is correcting an existing expense rather than adding one.
  const [editingExpense, setEditingExpense] = useState<ExpenseWithLines | null>(
    null,
  );

  if (form === "expense")
    return (
      <ExpenseForm
        onDone={() => {
          setForm(null);
          setEditingExpense(null);
        }}
        registerBalanceFils={summary.registerBalanceFils}
        bankBalanceFils={summary.bankBalanceFils}
        expense={editingExpense ?? undefined}
      />
    );
  if (form === "movement")
    return (
      <CashMovementForm
        onDone={() => setForm(null)}
        registerBalanceFils={summary.registerBalanceFils}
        bankBalanceFils={summary.bankBalanceFils}
      />
    );
  if (form === "transfer")
    return <TransferForm onDone={() => setForm(null)} />;
  if (form === "settlement")
    return <SettlementForm onDone={() => setForm(null)} />;
  if (form === "recurring")
    return <RecurringForm onDone={() => setForm(null)} />;

  return (
    <div>
      <PageHeader title="Money" subtitle="Cash, costs & payables" />

      {/* Tab bar */}
      <div className="border-line mb-6 flex gap-1 overflow-x-auto border-b">
        {TABS.map((t) => (
          <button
            key={t.v}
            onClick={() => setTab(t.v)}
            className={`-mb-px whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-semibold transition-colors ${
              tab === t.v
                ? "border-navy text-navy"
                : "text-ink-3 hover:text-ink border-transparent"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <Overview
          summary={summary}
          projection={projection}
          payablesAgeing={payablesAgeing}
          lock={lock}
          onForm={setForm}
          onTab={setTab}
        />
      )}
      {tab === "cashflow" && (
        <>
          <div className="mb-4">{periodPicker}</div>
          <CashFlowView
            ledgers={ledgers}
            projection={projection}
            onNew={() => setForm("settlement")}
          />
        </>
      )}
      {tab === "moneyout" && (
        <MoneyOut
          summary={summary}
          purchases={purchases}
          expenses={expenses}
          payablesAgeing={payablesAgeing}
          onNewExpense={() => {
            setEditingExpense(null);
            setForm("expense");
          }}
          onEditExpense={(expense) => {
            setEditingExpense(expense);
            setForm("expense");
          }}
          onRefresh={() => router.refresh()}
        />
      )}
      {tab === "cashlog" && (
        <CashLog
          movements={cashMovements}
          summary={summary}
          capital={capital}
          onNew={() => setForm("movement")}
          onTransfer={() => setForm("transfer")}
          onRefresh={() => router.refresh()}
        />
      )}
      {tab === "upcoming" && (
        <UpcomingView
          costs={recurringCosts}
          onNew={() => setForm("recurring")}
          registerBalanceFils={summary.registerBalanceFils}
          bankBalanceFils={summary.bankBalanceFils}
        />
      )}
    </div>
  );
}

function Overview({
  summary,
  projection,
  payablesAgeing,
  lock,
  onForm,
  onTab,
}: {
  summary: MoneySummary;
  projection: CashFlowProjection;
  payablesAgeing: PayableAgeing;
  lock: PeriodLockState;
  onForm: (f: FormKind) => void;
  onTab: (t: Tab) => void;
}) {
  const shouldHaveFils = summary.totalMoneyFils + projection.expectedIncomingFils;
  /*
   * Deliveries in the owed total whose cost is still a worker's estimate.
   *
   * Noted beside the figure rather than added to it: nobody knows what the
   * right number is until the owner approves each one, and inventing one would
   * be worse than saying the total is a floor.
   */
  const unpricedPayables = [
    ...payablesAgeing.overdue,
    ...payablesAgeing.dueSoon,
    ...payablesAgeing.later,
    ...payablesAgeing.undated,
  ].filter((p) => !p.costConfirmed).length;
  return (
    <div>
      {/* What I have */}
      <div className="text-ink-3 mb-2 text-xs font-bold tracking-wider uppercase">
        Money I have
      </div>
      <div className="mb-5 grid grid-cols-3 gap-3.5">
        <MetricCard
          label="Register (cash)"
          value={`${formatFils(summary.registerBalanceFils)} BHD`}
          accent="var(--color-navy)"
        />
        <MetricCard
          label="Bank account"
          value={`${formatFils(summary.bankBalanceFils)} BHD`}
        />
        <MetricCard
          label="Total money"
          value={`${formatFils(summary.totalMoneyFils)} BHD`}
          accent="var(--color-rush-green)"
        />
      </div>

      {/* What I should have */}
      <div className="text-ink-3 mb-2 text-xs font-bold tracking-wider uppercase">
        What I should have
      </div>
      <div className="mb-6 grid grid-cols-3 gap-3.5">
        <MetricCard
          label="Still owed (settlements)"
          value={`${formatFils(projection.expectedIncomingFils)} BHD`}
          accent="var(--color-rush-amber)"
        />
        <MetricCard
          label="Should have (have + owed)"
          value={`${formatFils(shouldHaveFils)} BHD`}
          accent="var(--color-navy)"
        />
        <MetricCard
          label="Unpaid / payables"
          value={`${formatFils(summary.payablesFils)} BHD`}
          accent="var(--color-rush-red)"
          note={
            unpricedPayables > 0
              ? unpricedPayables === 1
                ? "+ 1 delivery not yet priced"
                : `+ ${unpricedPayables} deliveries not yet priced`
              : undefined
          }
        />
      </div>

      <div className="mb-6 grid grid-cols-2 gap-3.5 sm:grid-cols-3">
        <MetricCard
          label="Expenses (month)"
          value={`${formatFils(summary.expensesMonthFils)} BHD`}
        />
        <MetricCard
          label="Inventory purchases (month)"
          value={`${formatFils(summary.inventoryPurchasesMonthFils)} BHD`}
        />
        {/*
          Where the money came from, beside how much there is. Total money and
          the Profit page never answered it: the shop can show a balance and a
          loss while nothing says the owner is funding both.
        */}
        <MetricCard
          label="My own money in"
          value={`${formatFils(summary.netCapitalFils)} BHD`}
          accent="var(--color-rush-blue)"
        />
      </div>

      <Card>
        <CardContent>
          <div className="text-ink mb-3 text-[15px] font-bold">
            Quick Actions
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <ActionButton
              icon={<Receipt size={19} />}
              label="Log Expense"
              onClick={() => onForm("expense")}
            />
            <ActionButton
              icon={<Banknote size={19} />}
              label="Cash Movement"
              onClick={() => onForm("movement")}
            />
            <ActionButton
              icon={<ArrowUpRight size={19} />}
              label="View Payables"
              onClick={() => onTab("moneyout")}
            />
          </div>
          <p className="text-ink-3 mt-4 text-xs leading-relaxed">
            Total money is your register plus bank, tracked in the Cash Log.
            Approving a daily closing adds cash sales to the register and creates
            the settlements you&apos;re still owed; reconciling them moves the
            money into the bank.
          </p>
          {/*
            One line, because whether a past month can still move is a fact
            about every figure on this page. The control is on the reconcile
            page, where a month is checked before it is closed.
          */}
          <p className="text-ink-3 mt-2 text-xs leading-relaxed">
            {lock.lockedThrough ? (
              <>
                Books closed through{" "}
                <strong className="text-ink">{lock.lockedThrough}</strong> —
                nothing dated on or before it can change.
              </>
            ) : (
              <>No month is closed yet, so past figures can still change.</>
            )}{" "}
            <Link
              href="/owner/money/reconcile"
              className="text-navy font-semibold"
            >
              Reconcile &amp; close
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function ActionButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="border-line hover:border-ink-3 hover:bg-bg flex items-center gap-2.5 rounded-xl border bg-card px-4 py-3 text-left transition-colors"
    >
      <span className="text-navy">{icon}</span>
      <span className="text-ink text-sm font-semibold">{label}</span>
    </button>
  );
}

const MONEYOUT_SUBS: { v: MoneyOutSub; label: string }[] = [
  { v: "purchases", label: "Inventory Purchases" },
  { v: "expenses", label: "Expenses" },
  { v: "payables", label: "Payables" },
];

function MoneyOut({
  purchases,
  expenses,
  payablesAgeing,
  summary,
  onNewExpense,
  onEditExpense,
  onRefresh,
}: {
  purchases: PurchaseRow[];
  expenses: ExpenseWithLines[];
  payablesAgeing: PayableAgeing;
  summary: MoneySummary;
  onNewExpense: () => void;
  onEditExpense: (expense: ExpenseWithLines) => void;
  onRefresh: () => void;
}) {
  const [sub, setSub] = useState<MoneyOutSub>("purchases");
  const [payingId, setPayingId] = useState<string | null>(null);

  async function pay(id: string, method: "cash" | "bank") {
    setPayingId(id);
    await fetch(`/api/money/purchases/${id}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paidMethod: method }),
    });
    setPayingId(null);
    onRefresh();
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="bg-bg inline-flex rounded-xl p-1">
          {MONEYOUT_SUBS.map((s) => (
            <button
              key={s.v}
              onClick={() => setSub(s.v)}
              className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors ${
                sub === s.v ? "text-navy bg-card shadow-sm" : "text-ink-3"
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>
        {sub === "expenses" && (
          <Button size="sm" onClick={onNewExpense}>
            <Plus size={15} className="mr-1" />
            New Expense
          </Button>
        )}
      </div>

      {sub === "purchases" && (
        <PurchaseTable rows={purchases} onPay={pay} payingId={payingId} />
      )}
      {sub === "payables" && (
        <PayablesView
          ageing={payablesAgeing}
          registerBalanceFils={summary.registerBalanceFils}
          bankBalanceFils={summary.bankBalanceFils}
          methods={PAYMENT_METHODS}
        />
      )}
      {sub === "expenses" && (
        <ExpenseListView expenses={expenses} onEdit={onEditExpense} />
      )}
    </div>
  );
}

const PAYABLE_STAGE: Record<string, string> = {
  ordered: "Ordered — not yet received",
  needs_review: "Awaiting review",
  approved: "Received",
};

function PurchaseTable({
  rows,
  onPay,
  payingId,
  emptyMessage = "No purchases yet.",
  showStage = false,
}: {
  rows: PurchaseRow[];
  onPay: (id: string, method: "cash" | "bank") => void;
  payingId: string | null;
  emptyMessage?: string;
  showStage?: boolean;
}) {
  const [choosingId, setChoosingId] = useState<string | null>(null);

  if (rows.length === 0) return <EmptyState message={emptyMessage} />;
  return (
    <Card className="p-0">
      {rows.map((p, i) => (
        <div
          key={p.id}
          className={`flex items-center gap-4 px-5 py-4 ${
            i > 0 ? "border-line-2 border-t" : ""
          }`}
        >
          <Link
            href={`/owner/purchases/${p.id}`}
            className="group min-w-0 flex-1"
          >
            <div className="text-[15px] font-bold group-hover:text-navy">
              {p.supplierName}
            </div>
            <div className="text-ink-3 text-[13px]">
              {p.purchasedOn}
              {showStage && PAYABLE_STAGE[p.status]
                ? ` · ${PAYABLE_STAGE[p.status]}`
                : ""}
            </div>
          </Link>
          {p.isPaid ? (
            <Badge variant="green">
              Paid{p.paidMethod ? ` (${p.paidMethod})` : ""}
            </Badge>
          ) : (
            <Badge variant="amber">
              {p.dueDate ? `Due ${p.dueDate}` : "Unpaid"}
            </Badge>
          )}
          <div className="text-ink w-28 text-right font-mono text-sm font-bold">
            {formatFils(p.totalFils)}
          </div>
          {!p.isPaid && choosingId !== p.id && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setChoosingId(p.id)}
              disabled={payingId === p.id}
            >
              {payingId === p.id ? "Paying..." : "Pay"}
            </Button>
          )}
          {!p.isPaid && choosingId === p.id && payingId !== p.id && (
            <div className="flex gap-1.5">
              <Button
                size="sm"
                onClick={() => {
                  setChoosingId(null);
                  onPay(p.id, "cash");
                }}
              >
                Cash
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setChoosingId(null);
                  onPay(p.id, "bank");
                }}
              >
                Bank
              </Button>
              <button
                className="text-ink-3 hover:text-ink px-1 text-xs"
                onClick={() => setChoosingId(null)}
              >
                &times;
              </button>
            </div>
          )}
        </div>
      ))}
    </Card>
  );
}

function ExpenseListView({
  expenses,
  onEdit,
}: {
  expenses: ExpenseWithLines[];
  onEdit: (expense: ExpenseWithLines) => void;
}) {
  const router = useRouter();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(id: string) {
    setDeletingId(id);
    setError(null);
    const res = await fetch(`/api/money/expenses/${id}`, { method: "DELETE" });
    setDeletingId(null);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(
        typeof data.error === "string" ? data.error : "Could not delete.",
      );
      return;
    }
    router.refresh();
  }

  if (expenses.length === 0)
    return <EmptyState message="No expenses logged yet." />;

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <div className="bg-rush-red-bg text-rush-red rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}
      {expenses.map((e) => (
        <Card key={e.id} className="p-0">
          <div className="border-line-2 flex items-center justify-between border-b px-5 py-3.5">
            <div className="flex items-center gap-3">
              <span className="text-ink-2 font-mono text-[13px]">
                {e.recognisedOn}
              </span>
              {e.note && (
                <span className="text-ink text-sm font-semibold">{e.note}</span>
              )}
              <Badge variant="default">{e.method}</Badge>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-ink font-mono text-sm font-bold">
                {formatFils(e.totalFils)} BHD
              </span>
              <button
                onClick={() => onEdit(e)}
                className="text-ink-3 hover:text-navy"
                aria-label="Edit expense"
                title="Edit — changing the method moves the money"
              >
                <Pencil size={15} />
              </button>
              <button
                onClick={() => remove(e.id)}
                disabled={deletingId === e.id}
                className="text-ink-3 hover:text-rush-red"
                aria-label="Delete expense"
              >
                <Trash2 size={16} />
              </button>
            </div>
          </div>
          <div className="px-5 py-2">
            {e.lines.map((l, i) => (
              <div
                key={l.id}
                className={`flex items-center justify-between py-2 ${
                  i > 0 ? "border-line-2 border-t" : ""
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Badge variant="default">{l.category}</Badge>
                  {l.description && (
                    <span className="text-ink-3 text-[13px]">
                      {l.description}
                    </span>
                  )}
                </span>
                <span className="text-ink font-mono text-[13px] font-semibold">
                  {formatFils(l.amountFils)}
                </span>
              </div>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}

function CashLog({
  movements,
  summary,
  capital,
  onNew,
  onTransfer,
  onRefresh,
}: {
  movements: CashMovement[];
  summary: MoneySummary;
  capital: {
    position: CapitalPosition;
    entries: OwnerCapitalEntry[];
    unclassified: CashMovement[];
    fundingGapFils: number;
  };
  onNew: () => void;
  onTransfer: () => void;
  onRefresh: () => void;
}) {
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // The delete used to ignore the response entirely, so a refusal looked
  // identical to a success: the row stayed, and nothing said why. The service
  // now refuses movements posted by another record, and that reason has to
  // reach the owner.
  async function remove(id: string) {
    setDeletingId(id);
    setDeleteError(null);
    const res = await fetch(`/api/money/cash-movements/${id}`, {
      method: "DELETE",
    });
    setDeletingId(null);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setDeleteError(
        typeof data.error === "string"
          ? data.error
          : "Could not delete this movement.",
      );
      return;
    }
    onRefresh();
  }

  return (
    <div>
      <div className="mb-4 grid grid-cols-3 gap-3.5">
        <MetricCard
          label="Register (cash)"
          value={`${formatFils(summary.registerBalanceFils)} BHD`}
          accent="var(--color-navy)"
        />
        <MetricCard
          label="Bank account"
          value={`${formatFils(summary.bankBalanceFils)} BHD`}
        />
        <MetricCard
          label="Total money"
          value={`${formatFils(summary.totalMoneyFils)} BHD`}
          accent="var(--color-rush-green)"
        />
      </div>
      {/* The owner's own money, above the movements it describes. */}
      <CapitalPanel
        position={capital.position}
        entries={capital.entries}
        unclassified={capital.unclassified}
        totalMoneyFils={summary.totalMoneyFils}
        fundingGapFils={capital.fundingGapFils}
        registerBalanceFils={summary.registerBalanceFils}
        bankBalanceFils={summary.bankBalanceFils}
      />

      <div className="mb-4 flex items-center justify-between">
        <p className="text-ink-3 text-sm">
          Manual money in/out — the source of truth for cash position.
        </p>
        <div className="flex gap-2">
          <Link
            href="/owner/money/reconcile"
            className="border-line bg-card text-ink hover:bg-bg hover:border-ink-3 inline-flex h-8 items-center rounded-lg border px-3 text-xs font-semibold transition-colors"
          >
            Reconcile
          </Link>
          <Link
            href="/owner/money/adjust"
            className="border-line bg-card text-ink hover:bg-bg hover:border-ink-3 inline-flex h-8 items-center rounded-lg border px-3 text-xs font-semibold transition-colors"
          >
            Adjust Balances
          </Link>
          <Button size="sm" variant="secondary" onClick={onTransfer}>
            <ArrowUpRight size={15} className="mr-1" />
            Deposit to Bank
          </Button>
          <Button size="sm" onClick={onNew}>
            <Plus size={15} className="mr-1" />
            Add Movement
          </Button>
        </div>
      </div>

      {deleteError && (
        <div className="bg-rush-red-bg text-rush-red mb-4 rounded-xl px-4 py-3 text-sm">
          {deleteError}
        </div>
      )}

      {movements.length === 0 ? (
        <EmptyState message="No cash movements recorded yet." />
      ) : (
        <Card className="p-0">
          {movements.map((m, i) => (
            <div
              key={m.id}
              className={`flex items-center gap-4 px-5 py-4 ${
                i > 0 ? "border-line-2 border-t" : ""
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  m.direction === "in" ? "bg-rush-green-bg" : "bg-rush-red-bg"
                }`}
              >
                {m.direction === "in" ? (
                  <ArrowDownLeft size={16} className="text-rush-green" />
                ) : (
                  <ArrowUpRight size={16} className="text-rush-red" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14.5px] font-semibold">{m.reason}</div>
                <div className="text-ink-3 text-[12.5px]">
                  {m.occurredOn} · {m.method} ·{" "}
                  {m.account === "bank" ? "Bank" : "Register"}
                  {m.affectsPl && " · affects P&L"}
                </div>
              </div>
              {m.affectsPl ? (
                <Badge variant="amber">P&amp;L</Badge>
              ) : (
                <span className="text-ink-3 text-xs">Cash only</span>
              )}
              <div
                className={`w-28 text-right font-mono text-sm font-bold ${
                  m.direction === "in" ? "text-rush-green" : "text-ink"
                }`}
              >
                {m.direction === "in" ? "+" : "−"}
                {formatFils(m.amountFils)}
              </div>
              {m.sourceType ? (
                // Posted by another record (an expense, a purchase payment, a
                // settlement…). Deleting it here would leave that record
                // claiming money moved when it did not, so the fix belongs on
                // the record itself. The service refuses it either way; this
                // just stops the owner reaching for a button that cannot work.
                <span
                  className="text-ink-3 shrink-0 text-[11px]"
                  title={`Posted by a ${m.sourceType.replace(/_/g, " ")}. Reverse it on that record, not here.`}
                >
                  Linked
                </span>
              ) : (
                <button
                  onClick={() => remove(m.id)}
                  disabled={deletingId === m.id}
                  className="text-ink-3 hover:text-rush-red"
                  aria-label="Delete movement"
                >
                  <Trash2 size={16} />
                </button>
              )}
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
