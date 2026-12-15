/**
 * GENERATED FILE — do not edit by hand.
 *
 * Written by `npm run db:types` from the isolated dev cluster
 * (scripts/dev-db.sh), which has every migration in this branch applied. It
 * therefore describes the schema this branch EXPECTS, which is not yet the
 * schema production has: the migrations under supabase/migrations await the
 * owner's approval before being applied there.
 *
 * 42 tables, 4 views, 3 enums, 46 functions.
 */

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export interface Database {
  public: {
    Tables: {
      account_opening_balances: {
        Row: {
          id: string;
          account: string;
          effective_on: string;
          amount_fils: number;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          account: string;
          effective_on: string;
          amount_fils: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          account?: string;
          effective_on?: string;
          amount_fils?: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      balance_adjustments: {
        Row: {
          id: string;
          account: string;
          expected_fils: number;
          actual_fils: number;
          diff_fils: number;
          note: string | null;
          occurred_on: string;
          created_by: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          account: string;
          expected_fils: number;
          actual_fils: number;
          diff_fils: number;
          note?: string | null;
          occurred_on?: string;
          created_by?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          account?: string;
          expected_fils?: number;
          actual_fils?: number;
          diff_fils?: number;
          note?: string | null;
          occurred_on?: string;
          created_by?: string | null;
          created_at?: string;
        };
      };
      bank_reconciliations: {
        Row: {
          id: string;
          account: string;
          as_of: string;
          statement_balance_fils: number;
          book_balance_fils: number;
          cleared_balance_fils: number;
          unexplained_fils: number;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          account: string;
          as_of: string;
          statement_balance_fils: number;
          book_balance_fils: number;
          cleared_balance_fils: number;
          unexplained_fils: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          account?: string;
          as_of?: string;
          statement_balance_fils?: number;
          book_balance_fils?: number;
          cleared_balance_fils?: number;
          unexplained_fils?: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      cash_movements: {
        Row: {
          id: string;
          direction: string;
          reason: string;
          amount_fils: number;
          method: string;
          occurred_on: string;
          affects_pl: boolean;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
          account: string;
          source_type: string | null;
          source_id: string | null;
          cleared_on: string | null;
        };
        Insert: {
          id?: string;
          direction: string;
          reason: string;
          amount_fils: number;
          method?: string;
          occurred_on?: string;
          affects_pl?: boolean;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          account?: string;
          source_type?: string | null;
          source_id?: string | null;
          cleared_on?: string | null;
        };
        Update: {
          id?: string;
          direction?: string;
          reason?: string;
          amount_fils?: number;
          method?: string;
          occurred_on?: string;
          affects_pl?: boolean;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          account?: string;
          source_type?: string | null;
          source_id?: string | null;
          cleared_on?: string | null;
        };
      };
      commission_recompute_rows: {
        Row: {
          recompute_id: string;
          settlement_id: string;
          sales_date: string;
          accrued_before: number | null;
          accrued_after: number;
          expected_before: number;
          expected_after: number;
        };
        Insert: {
          recompute_id: string;
          settlement_id: string;
          sales_date: string;
          accrued_before?: number | null;
          accrued_after: number;
          expected_before: number;
          expected_after: number;
        };
        Update: {
          recompute_id?: string;
          settlement_id?: string;
          sales_date?: string;
          accrued_before?: number | null;
          accrued_after?: number;
          expected_before?: number;
          expected_after?: number;
        };
      };
      commission_recomputes: {
        Row: {
          id: string;
          platform_id: string | null;
          platform: string;
          period_from: string;
          period_to: string;
          status: string;
          day_count: number;
          delta_fils: number;
          note: string | null;
          created_by: string | null;
          created_at: string;
          reversed_at: string | null;
        };
        Insert: {
          id?: string;
          platform_id?: string | null;
          platform: string;
          period_from: string;
          period_to: string;
          status?: string;
          day_count?: number;
          delta_fils?: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          reversed_at?: string | null;
        };
        Update: {
          id?: string;
          platform_id?: string | null;
          platform?: string;
          period_from?: string;
          period_to?: string;
          status?: string;
          day_count?: number;
          delta_fils?: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          reversed_at?: string | null;
        };
      };
      complimentary_logs: {
        Row: {
          id: string;
          description: string;
          amount_fils: number;
          reason: string;
          notes: string | null;
          occurred_at: string;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
          created_at: string;
          updated_at: string;
          product_id: string | null;
          cost_fils: number;
        };
        Insert: {
          id?: string;
          description: string;
          amount_fils: number;
          reason: string;
          notes?: string | null;
          occurred_at?: string;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          product_id?: string | null;
          cost_fils?: number;
        };
        Update: {
          id?: string;
          description?: string;
          amount_fils?: number;
          reason?: string;
          notes?: string | null;
          occurred_at?: string;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          product_id?: string | null;
          cost_fils?: number;
        };
      };
      cost_restatements: {
        Row: {
          id: string;
          seq: number;
          inventory_item_id: string;
          from_method: string;
          to_method: string;
          old_rate_fils: number;
          new_rate_fils: number;
          period_from: string;
          period_to: string;
          status: string;
          set_item_fixed: boolean;
          prev_method: string | null;
          prev_default_cost: number | null;
          note: string | null;
          created_by: string | null;
          created_at: string;
          applied_at: string | null;
          reversed_at: string | null;
        };
        Insert: {
          id?: string;
          seq?: number;
          inventory_item_id: string;
          from_method: string;
          to_method: string;
          old_rate_fils: number;
          new_rate_fils: number;
          period_from: string;
          period_to: string;
          status?: string;
          set_item_fixed?: boolean;
          prev_method?: string | null;
          prev_default_cost?: number | null;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          applied_at?: string | null;
          reversed_at?: string | null;
        };
        Update: {
          id?: string;
          seq?: number;
          inventory_item_id?: string;
          from_method?: string;
          to_method?: string;
          old_rate_fils?: number;
          new_rate_fils?: number;
          period_from?: string;
          period_to?: string;
          status?: string;
          set_item_fixed?: boolean;
          prev_method?: string | null;
          prev_default_cost?: number | null;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          applied_at?: string | null;
          reversed_at?: string | null;
        };
      };
      count_receipt_order: {
        Row: {
          count_id: string;
          purchase_id: string;
          arrived_after: boolean;
          decided_by: string | null;
          decided_at: string;
        };
        Insert: {
          count_id: string;
          purchase_id: string;
          arrived_after: boolean;
          decided_by?: string | null;
          decided_at?: string;
        };
        Update: {
          count_id?: string;
          purchase_id?: string;
          arrived_after?: boolean;
          decided_by?: string | null;
          decided_at?: string;
        };
      };
      daily_closing_delivery_lines: {
        Row: {
          id: string;
          closing_id: string;
          platform_id: string;
          sales_fils: number;
          orders: number;
          created_at: string;
          commission_bps: number | null;
          fixed_fee_fils: number | null;
          commission_fils: number | null;
        };
        Insert: {
          id?: string;
          closing_id: string;
          platform_id: string;
          sales_fils?: number;
          orders?: number;
          created_at?: string;
          commission_bps?: number | null;
          fixed_fee_fils?: number | null;
          commission_fils?: number | null;
        };
        Update: {
          id?: string;
          closing_id?: string;
          platform_id?: string;
          sales_fils?: number;
          orders?: number;
          created_at?: string;
          commission_bps?: number | null;
          fixed_fee_fils?: number | null;
          commission_fils?: number | null;
        };
      };
      daily_closings: {
        Row: {
          id: string;
          report_date: string;
          total_orders: number;
          discount_fils: number;
          cash_sales_fils: number;
          card_sales_fils: number;
          benefitpay_sales_fils: number;
          delivery_sales_fils: number;
          net_sales_fils: number;
          cash_counted_fils: number | null;
          cash_expected_fils: number;
          cash_variance_fils: number | null;
          notes: string | null;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
          created_at: string;
          updated_at: string;
          cash_orders: number;
          card_orders: number;
          benefitpay_orders: number;
        };
        Insert: {
          id?: string;
          report_date: string;
          total_orders?: number;
          discount_fils?: number;
          cash_sales_fils?: number;
          card_sales_fils?: number;
          benefitpay_sales_fils?: number;
          delivery_sales_fils?: number;
          net_sales_fils?: number;
          cash_counted_fils?: number | null;
          cash_expected_fils?: number;
          cash_variance_fils?: number | null;
          notes?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          cash_orders?: number;
          card_orders?: number;
          benefitpay_orders?: number;
        };
        Update: {
          id?: string;
          report_date?: string;
          total_orders?: number;
          discount_fils?: number;
          cash_sales_fils?: number;
          card_sales_fils?: number;
          benefitpay_sales_fils?: number;
          delivery_sales_fils?: number;
          net_sales_fils?: number;
          cash_counted_fils?: number | null;
          cash_expected_fils?: number;
          cash_variance_fils?: number | null;
          notes?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          cash_orders?: number;
          card_orders?: number;
          benefitpay_orders?: number;
        };
      };
      delivery_platform_rates: {
        Row: {
          id: string;
          platform_id: string;
          effective_from: string;
          commission_bps: number;
          fixed_fee_fils: number;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          platform_id: string;
          effective_from: string;
          commission_bps: number;
          fixed_fee_fils: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          platform_id?: string;
          effective_from?: string;
          commission_bps?: number;
          fixed_fee_fils?: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      delivery_platforms: {
        Row: {
          id: string;
          name: string;
          commission_bps: number;
          fixed_fee_fils: number;
          active: boolean;
          sort_order: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          commission_bps?: number;
          fixed_fee_fils?: number;
          active?: boolean;
          sort_order?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          commission_bps?: number;
          fixed_fee_fils?: number;
          active?: boolean;
          sort_order?: number;
          created_at?: string;
          updated_at?: string;
        };
      };
      expense_edits: {
        Row: {
          id: string;
          expense_id: string;
          edited_by: string | null;
          edited_at: string;
          before_json: Json;
          after_json: Json;
          note: string | null;
          kind: string;
        };
        Insert: {
          id?: string;
          expense_id: string;
          edited_by?: string | null;
          edited_at?: string;
          before_json: Json;
          after_json: Json;
          note?: string | null;
          kind?: string;
        };
        Update: {
          id?: string;
          expense_id?: string;
          edited_by?: string | null;
          edited_at?: string;
          before_json?: Json;
          after_json?: Json;
          note?: string | null;
          kind?: string;
        };
      };
      expense_lines: {
        Row: {
          id: string;
          expense_id: string;
          category: string;
          amount_fils: number;
          description: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          expense_id: string;
          category: string;
          amount_fils: number;
          description?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          expense_id?: string;
          category?: string;
          amount_fils?: number;
          description?: string | null;
          created_at?: string;
        };
      };
      expenses: {
        Row: {
          id: string;
          recognised_on: string;
          method: string;
          note: string | null;
          receipt_path: string | null;
          total_fils: number;
          created_by: string | null;
          created_at: string;
          updated_at: string;
          account: string;
          due_on: string | null;
          paid_on: string | null;
          reference: string | null;
          idempotency_key: string | null;
        };
        Insert: {
          id?: string;
          recognised_on?: string;
          method: string;
          note?: string | null;
          receipt_path?: string | null;
          total_fils?: number;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          account?: string;
          due_on?: string | null;
          paid_on?: string | null;
          reference?: string | null;
          idempotency_key?: string | null;
        };
        Update: {
          id?: string;
          recognised_on?: string;
          method?: string;
          note?: string | null;
          receipt_path?: string | null;
          total_fils?: number;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          account?: string;
          due_on?: string | null;
          paid_on?: string | null;
          reference?: string | null;
          idempotency_key?: string | null;
        };
      };
      inventory_cost_history: {
        Row: {
          id: string;
          seq: number;
          inventory_item_id: string;
          occurred_on: string;
          source_type: string;
          source_id: string | null;
          qty_delta: number;
          value_delta: number;
          qty_after: number | null;
          value_after: number | null;
          avg_after: number | null;
          unit_cost_fils: number | null;
          note: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          seq?: number;
          inventory_item_id: string;
          occurred_on: string;
          source_type: string;
          source_id?: string | null;
          qty_delta: number;
          value_delta: number;
          qty_after?: number | null;
          value_after?: number | null;
          avg_after?: number | null;
          unit_cost_fils?: number | null;
          note?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          seq?: number;
          inventory_item_id?: string;
          occurred_on?: string;
          source_type?: string;
          source_id?: string | null;
          qty_delta?: number;
          value_delta?: number;
          qty_after?: number | null;
          value_after?: number | null;
          avg_after?: number | null;
          unit_cost_fils?: number | null;
          note?: string | null;
          created_at?: string;
        };
      };
      inventory_count_items: {
        Row: {
          id: string;
          count_id: string;
          inventory_item_id: string;
          expected_base_qty: number;
          counted_base_qty: number;
          variance_base_qty: number;
          value_fils: number;
          created_at: string;
          excluded_at: string | null;
          excluded_by: string | null;
          excluded_kept_stock: boolean | null;
        };
        Insert: {
          id?: string;
          count_id: string;
          inventory_item_id: string;
          expected_base_qty?: number;
          counted_base_qty: number;
          variance_base_qty?: number;
          value_fils?: number;
          created_at?: string;
          excluded_at?: string | null;
          excluded_by?: string | null;
          excluded_kept_stock?: boolean | null;
        };
        Update: {
          id?: string;
          count_id?: string;
          inventory_item_id?: string;
          expected_base_qty?: number;
          counted_base_qty?: number;
          variance_base_qty?: number;
          value_fils?: number;
          created_at?: string;
          excluded_at?: string | null;
          excluded_by?: string | null;
          excluded_kept_stock?: boolean | null;
        };
      };
      inventory_counts: {
        Row: {
          id: string;
          notes: string | null;
          counted_at: string;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
          created_at: string;
          updated_at: string;
          effective_on: string | null;
          effective_at: string | null;
        };
        Insert: {
          id?: string;
          notes?: string | null;
          counted_at?: string;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          effective_on?: string | null;
          effective_at?: string | null;
        };
        Update: {
          id?: string;
          notes?: string | null;
          counted_at?: string;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          effective_on?: string | null;
          effective_at?: string | null;
        };
      };
      inventory_items: {
        Row: {
          id: string;
          name: string;
          category: string | null;
          base_unit: string;
          purchase_unit: string;
          units_per_purchase: number;
          expiry: Database["public"]["Enums"]["expiry_mode"];
          tracks_open: boolean;
          shelf_life_days: number | null;
          open_life_days: number | null;
          min_base_qty: number;
          max_base_qty: number | null;
          safety_days: number;
          supplier_id: string | null;
          stock_base_qty: number;
          stock_value_fils: number;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          created_at: string;
          updated_at: string;
          stock_unit: string;
          base_per_stock: number;
          default_cost_fils: number;
          costing_method: string;
          reviewed_by: string | null;
          reviewed_at: string | null;
          last_unit_cost_fils: number;
        };
        Insert: {
          id?: string;
          name: string;
          category?: string | null;
          base_unit: string;
          purchase_unit: string;
          units_per_purchase: number;
          expiry?: Database["public"]["Enums"]["expiry_mode"];
          tracks_open?: boolean;
          shelf_life_days?: number | null;
          open_life_days?: number | null;
          min_base_qty?: number;
          max_base_qty?: number | null;
          safety_days?: number;
          supplier_id?: string | null;
          stock_base_qty?: number;
          stock_value_fils?: number;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          stock_unit: string;
          base_per_stock?: number;
          default_cost_fils?: number;
          costing_method?: string;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          last_unit_cost_fils?: number;
        };
        Update: {
          id?: string;
          name?: string;
          category?: string | null;
          base_unit?: string;
          purchase_unit?: string;
          units_per_purchase?: number;
          expiry?: Database["public"]["Enums"]["expiry_mode"];
          tracks_open?: boolean;
          shelf_life_days?: number | null;
          open_life_days?: number | null;
          min_base_qty?: number;
          max_base_qty?: number | null;
          safety_days?: number;
          supplier_id?: string | null;
          stock_base_qty?: number;
          stock_value_fils?: number;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          stock_unit?: string;
          base_per_stock?: number;
          default_cost_fils?: number;
          costing_method?: string;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          last_unit_cost_fils?: number;
        };
      };
      inventory_usage: {
        Row: {
          id: string;
          occurred_on: string;
          source_type: string;
          source_id: string;
          inventory_item_id: string;
          product_id: string | null;
          product_group_id: string | null;
          product_group_name: string | null;
          qty_base: number;
          cogs_fils: number;
          created_at: string;
          usage_class: string;
          reclassified_from_id: string | null;
          reclass_note: string | null;
          reclassified_by: string | null;
          reclassified_at: string | null;
          original_cogs_fils: number | null;
          restated_cogs_fils: number | null;
          restatement_id: string | null;
        };
        Insert: {
          id?: string;
          occurred_on: string;
          source_type: string;
          source_id: string;
          inventory_item_id: string;
          product_id?: string | null;
          product_group_id?: string | null;
          product_group_name?: string | null;
          qty_base: number;
          cogs_fils: number;
          created_at?: string;
          usage_class?: string;
          reclassified_from_id?: string | null;
          reclass_note?: string | null;
          reclassified_by?: string | null;
          reclassified_at?: string | null;
          original_cogs_fils?: number | null;
          restated_cogs_fils?: number | null;
          restatement_id?: string | null;
        };
        Update: {
          id?: string;
          occurred_on?: string;
          source_type?: string;
          source_id?: string;
          inventory_item_id?: string;
          product_id?: string | null;
          product_group_id?: string | null;
          product_group_name?: string | null;
          qty_base?: number;
          cogs_fils?: number;
          created_at?: string;
          usage_class?: string;
          reclassified_from_id?: string | null;
          reclass_note?: string | null;
          reclassified_by?: string | null;
          reclassified_at?: string | null;
          original_cogs_fils?: number | null;
          restated_cogs_fils?: number | null;
          restatement_id?: string | null;
        };
      };
      owner_capital_entries: {
        Row: {
          id: string;
          kind: string;
          account: string;
          amount_fils: number;
          occurred_on: string;
          note: string | null;
          adopted_movement: boolean;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          kind: string;
          account: string;
          amount_fils: number;
          occurred_on: string;
          note?: string | null;
          adopted_movement?: boolean;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          kind?: string;
          account?: string;
          amount_fils?: number;
          occurred_on?: string;
          note?: string | null;
          adopted_movement?: boolean;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      period_locks: {
        Row: {
          id: string;
          seq: number;
          locked_through: string | null;
          note: string | null;
          created_by: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          locked_through?: string | null;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          locked_through?: string | null;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
        };
      };
      platform_invoices: {
        Row: {
          id: string;
          platform_id: string | null;
          channel: string;
          platform: string | null;
          period_from: string;
          period_to: string;
          reference: string | null;
          total_fils: number;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          platform_id?: string | null;
          channel: string;
          platform?: string | null;
          period_from: string;
          period_to: string;
          reference?: string | null;
          total_fils: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          platform_id?: string | null;
          channel?: string;
          platform?: string | null;
          period_from?: string;
          period_to?: string;
          reference?: string | null;
          total_fils?: number;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      pos_imports: {
        Row: {
          id: string;
          report_type: string;
          branch: string;
          report_date: string;
          file_name: string;
          file_hash: string;
          uploaded_by: string | null;
          uploaded_at: string;
          status: string;
          row_count: number | null;
          error_summary: string | null;
          inventory_deducted: boolean;
          deduction_details: Json | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          report_type?: string;
          branch: string;
          report_date: string;
          file_name: string;
          file_hash: string;
          uploaded_by?: string | null;
          uploaded_at?: string;
          status?: string;
          row_count?: number | null;
          error_summary?: string | null;
          inventory_deducted?: boolean;
          deduction_details?: Json | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          report_type?: string;
          branch?: string;
          report_date?: string;
          file_name?: string;
          file_hash?: string;
          uploaded_by?: string | null;
          uploaded_at?: string;
          status?: string;
          row_count?: number | null;
          error_summary?: string | null;
          inventory_deducted?: boolean;
          deduction_details?: Json | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      pos_item_catalog: {
        Row: {
          id: string;
          pos_item_id: number;
          pos_item_name: string;
          pos_category: string | null;
          first_seen_at: string;
          last_seen_at: string;
          product_id: string | null;
          ignore: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          pos_item_id: number;
          pos_item_name: string;
          pos_category?: string | null;
          first_seen_at?: string;
          last_seen_at?: string;
          product_id?: string | null;
          ignore?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          pos_item_id?: number;
          pos_item_name?: string;
          pos_category?: string | null;
          first_seen_at?: string;
          last_seen_at?: string;
          product_id?: string | null;
          ignore?: boolean;
          created_at?: string;
          updated_at?: string;
        };
      };
      pos_raw_rows: {
        Row: {
          id: string;
          import_id: string;
          sheet: string;
          row_number: number;
          raw_cells: Json;
        };
        Insert: {
          id?: string;
          import_id: string;
          sheet: string;
          row_number: number;
          raw_cells: Json;
        };
        Update: {
          id?: string;
          import_id?: string;
          sheet?: string;
          row_number?: number;
          raw_cells?: Json;
        };
      };
      pos_sales_rows: {
        Row: {
          id: string;
          import_id: string;
          raw_row_id: string | null;
          pos_item_id: number;
          pos_item_name: string;
          category: string | null;
          qty_sold: number;
          amount_fils: number;
          product_id: string | null;
          status: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          import_id: string;
          raw_row_id?: string | null;
          pos_item_id: number;
          pos_item_name: string;
          category?: string | null;
          qty_sold: number;
          amount_fils: number;
          product_id?: string | null;
          status?: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          import_id?: string;
          raw_row_id?: string | null;
          pos_item_id?: number;
          pos_item_name?: string;
          category?: string | null;
          qty_sold?: number;
          amount_fils?: number;
          product_id?: string | null;
          status?: string;
          created_at?: string;
        };
      };
      product_groups: {
        Row: {
          id: string;
          name: string;
          sort_order: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          sort_order?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          sort_order?: number;
          created_at?: string;
          updated_at?: string;
        };
      };
      products: {
        Row: {
          id: string;
          name: string;
          category: string | null;
          price_fils: number;
          pos_item_id: number | null;
          created_at: string;
          updated_at: string;
          group_id: string | null;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
        };
        Insert: {
          id?: string;
          name: string;
          category?: string | null;
          price_fils?: number;
          pos_item_id?: number | null;
          created_at?: string;
          updated_at?: string;
          group_id?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
        };
        Update: {
          id?: string;
          name?: string;
          category?: string | null;
          price_fils?: number;
          pos_item_id?: number | null;
          created_at?: string;
          updated_at?: string;
          group_id?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
        };
      };
      profiles: {
        Row: {
          id: string;
          role: Database["public"]["Enums"]["user_role"];
          display_name: string | null;
          created_at: string;
        };
        Insert: {
          id: string;
          role?: Database["public"]["Enums"]["user_role"];
          display_name?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          role?: Database["public"]["Enums"]["user_role"];
          display_name?: string | null;
          created_at?: string;
        };
      };
      purchase_items: {
        Row: {
          id: string;
          purchase_id: string;
          inventory_item_id: string;
          purchase_qty: number;
          base_qty: number;
          unit_cost_fils: number;
          line_total_fils: number;
          created_at: string;
          expiry_date: string | null;
        };
        Insert: {
          id?: string;
          purchase_id: string;
          inventory_item_id: string;
          purchase_qty: number;
          base_qty: number;
          unit_cost_fils: number;
          line_total_fils: number;
          created_at?: string;
          expiry_date?: string | null;
        };
        Update: {
          id?: string;
          purchase_id?: string;
          inventory_item_id?: string;
          purchase_qty?: number;
          base_qty?: number;
          unit_cost_fils?: number;
          line_total_fils?: number;
          created_at?: string;
          expiry_date?: string | null;
        };
      };
      purchases: {
        Row: {
          id: string;
          supplier_id: string | null;
          purchased_on: string;
          is_paid: boolean;
          due_date: string | null;
          total_fils: number;
          image_path: string | null;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          created_at: string;
          updated_at: string;
          paid_method: string | null;
          paid_on: string | null;
          received_on: string | null;
          effective_at: string | null;
        };
        Insert: {
          id?: string;
          supplier_id?: string | null;
          purchased_on?: string;
          is_paid?: boolean;
          due_date?: string | null;
          total_fils?: number;
          image_path?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          paid_method?: string | null;
          paid_on?: string | null;
          received_on?: string | null;
          effective_at?: string | null;
        };
        Update: {
          id?: string;
          supplier_id?: string | null;
          purchased_on?: string;
          is_paid?: boolean;
          due_date?: string | null;
          total_fils?: number;
          image_path?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          paid_method?: string | null;
          paid_on?: string | null;
          received_on?: string | null;
          effective_at?: string | null;
        };
      };
      recipe_ingredients: {
        Row: {
          id: string;
          product_id: string;
          inventory_item_id: string;
          qty_base: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          product_id: string;
          inventory_item_id: string;
          qty_base: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          product_id?: string;
          inventory_item_id?: string;
          qty_base?: number;
          created_at?: string;
        };
      };
      recurring_costs: {
        Row: {
          id: string;
          name: string;
          cost_type: string;
          amount_fils: number;
          frequency: string;
          next_due_date: string;
          default_method: string;
          active: boolean;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          cost_type?: string;
          amount_fils: number;
          frequency?: string;
          next_due_date: string;
          default_method?: string;
          active?: boolean;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          cost_type?: string;
          amount_fils?: number;
          frequency?: string;
          next_due_date?: string;
          default_method?: string;
          active?: boolean;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      register_cash_outs: {
        Row: {
          id: string;
          kind: string;
          amount_fils: number;
          reason: string;
          note: string | null;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
          created_at: string;
          updated_at: string;
          idempotency_key: string | null;
        };
        Insert: {
          id?: string;
          kind: string;
          amount_fils: number;
          reason: string;
          note?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          idempotency_key?: string | null;
        };
        Update: {
          id?: string;
          kind?: string;
          amount_fils?: number;
          reason?: string;
          note?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          idempotency_key?: string | null;
        };
      };
      restatement_rows: {
        Row: {
          restatement_id: string;
          usage_id: string;
          cogs_before_fils: number;
          cogs_after_fils: number;
        };
        Insert: {
          restatement_id: string;
          usage_id: string;
          cogs_before_fils: number;
          cogs_after_fils: number;
        };
        Update: {
          restatement_id?: string;
          usage_id?: string;
          cogs_before_fils?: number;
          cogs_after_fils?: number;
        };
      };
      settlement_allocations: {
        Row: {
          id: string;
          settlement_payment_id: string;
          settlement_id: string;
          amount_fils: number;
          created_by: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          settlement_payment_id: string;
          settlement_id: string;
          amount_fils: number;
          created_by?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          settlement_payment_id?: string;
          settlement_id?: string;
          amount_fils?: number;
          created_by?: string | null;
          created_at?: string;
        };
      };
      settlement_payments: {
        Row: {
          id: string;
          channel: string;
          platform: string | null;
          kind: string;
          amount_fils: number;
          received_on: string | null;
          period_from: string | null;
          period_to: string | null;
          fee_type: string | null;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
          reference: string | null;
          idempotency_key: string | null;
          fee_kind: string | null;
          invoice_id: string | null;
        };
        Insert: {
          id?: string;
          channel: string;
          platform?: string | null;
          kind: string;
          amount_fils: number;
          received_on?: string | null;
          period_from?: string | null;
          period_to?: string | null;
          fee_type?: string | null;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          reference?: string | null;
          idempotency_key?: string | null;
          fee_kind?: string | null;
          invoice_id?: string | null;
        };
        Update: {
          id?: string;
          channel?: string;
          platform?: string | null;
          kind?: string;
          amount_fils?: number;
          received_on?: string | null;
          period_from?: string | null;
          period_to?: string | null;
          fee_type?: string | null;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          reference?: string | null;
          idempotency_key?: string | null;
          fee_kind?: string | null;
          invoice_id?: string | null;
        };
      };
      settlements: {
        Row: {
          id: string;
          channel: string;
          platform: string | null;
          period_label: string;
          expected_fils: number;
          accrued_fee_fils: number | null;
          retired_fils: number;
          received_on: string | null;
          status: string;
          note: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
          sales_date: string;
          gross_fils: number | null;
          source_closing_id: string | null;
          auto_created: boolean;
          received_fee_fils: number | null;
        };
        Insert: {
          id?: string;
          channel: string;
          platform?: string | null;
          period_label: string;
          expected_fils: number;
          accrued_fee_fils?: number | null;
          retired_fils?: number;
          received_on?: string | null;
          status?: string;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          sales_date: string;
          gross_fils?: number | null;
          source_closing_id?: string | null;
          auto_created?: boolean;
          received_fee_fils?: number | null;
        };
        Update: {
          id?: string;
          channel?: string;
          platform?: string | null;
          period_label?: string;
          expected_fils?: number;
          accrued_fee_fils?: number | null;
          retired_fils?: number;
          received_on?: string | null;
          status?: string;
          note?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          sales_date?: string;
          gross_fils?: number | null;
          source_closing_id?: string | null;
          auto_created?: boolean;
          received_fee_fils?: number | null;
        };
      };
      suppliers: {
        Row: {
          id: string;
          name: string;
          lead_time_days: number;
          notes: string | null;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          lead_time_days?: number;
          notes?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          lead_time_days?: number;
          notes?: string | null;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      waste_logs: {
        Row: {
          id: string;
          inventory_item_id: string;
          base_qty: number;
          value_fils: number;
          reason: string;
          notes: string | null;
          occurred_at: string;
          status: Database["public"]["Enums"]["review_status"];
          created_by: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
          created_at: string;
          updated_at: string;
          consumed_base_qty: number | null;
          effective_on: string | null;
        };
        Insert: {
          id?: string;
          inventory_item_id: string;
          base_qty: number;
          value_fils?: number;
          reason: string;
          notes?: string | null;
          occurred_at?: string;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          consumed_base_qty?: number | null;
          effective_on?: string | null;
        };
        Update: {
          id?: string;
          inventory_item_id?: string;
          base_qty?: number;
          value_fils?: number;
          reason?: string;
          notes?: string | null;
          occurred_at?: string;
          status?: Database["public"]["Enums"]["review_status"];
          created_by?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
          consumed_base_qty?: number | null;
          effective_on?: string | null;
        };
      };
    };
    Views: {
      delivery_platforms_worker: {
        Row: {
          id: string | null;
          name: string | null;
          active: boolean | null;
          sort_order: number | null;
        };
      };
      inventory_items_worker: {
        Row: {
          id: string | null;
          name: string | null;
          category: string | null;
          base_unit: string | null;
          stock_unit: string | null;
          base_per_stock: number | null;
          purchase_unit: string | null;
          units_per_purchase: number | null;
          expiry: Database["public"]["Enums"]["expiry_mode"] | null;
          tracks_open: boolean | null;
          shelf_life_days: number | null;
          open_life_days: number | null;
          min_base_qty: number | null;
          max_base_qty: number | null;
          safety_days: number | null;
          supplier_id: string | null;
          stock_base_qty: number | null;
          status: Database["public"]["Enums"]["review_status"] | null;
          created_at: string | null;
          created_by: string | null;
        };
      };
      purchase_items_worker: {
        Row: {
          id: string | null;
          purchase_id: string | null;
          inventory_item_id: string | null;
          purchase_qty: number | null;
          base_qty: number | null;
          expiry_date: string | null;
          created_at: string | null;
        };
      };
      purchases_worker: {
        Row: {
          id: string | null;
          supplier_id: string | null;
          purchased_on: string | null;
          is_paid: boolean | null;
          due_date: string | null;
          status: Database["public"]["Enums"]["review_status"] | null;
          created_by: string | null;
          received_on: string | null;
          created_at: string | null;
        };
      };
    };
    Functions: {
      /** (p_payment_id uuid, p_settlement_ids uuid[] DEFAULT NULL::uuid[], p_actor uuid DEFAULT NULL::uuid) returns bigint */
      allocate_settlement_payment: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_item_id uuid, p_from_method text, p_to_method text, p_old_rate_fils numeric, p_new_rate_fils numeric, p_period_from date, p_period_to date, p_note text, p_set_item_fixed boolean, p_actor uuid) returns uuid */
      apply_cost_restatement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_count_id uuid, p_reviewed_by uuid, p_lines jsonb, p_guard jsonb, p_expect_status text, p_set_status text, p_receipt_order jsonb) returns void */
      apply_count_approval: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_count_id uuid, p_reviewed_by uuid, p_notes text, p_effective_on date, p_set_effective_at boolean, p_effective_at timestamp with time zone, p_lines jsonb, p_plan jsonb, p_guard jsonb, p_expect_status text, p_set_status text, p_revert_first boolean, p_receipt_order jsonb) returns void */
      apply_count_edit: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_count_id uuid, p_lines jsonb) returns integer */
      apply_count_plan_lines: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_item_id uuid, p_qty_delta numeric, p_value_delta bigint, p_source_type text, p_source_id uuid, p_occurred_on date, p_unit_cost_fils numeric, p_note text, p_refresh_last_cost boolean) returns void */
      apply_stock_delta: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_closing_id uuid, p_expected_fils bigint, p_variance_fils bigint, p_cash_in_fils bigint, p_settlements jsonb, p_reviewer uuid) returns uuid */
      approve_daily_closing: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_item_ids uuid[], p_guard jsonb) returns void */
      check_count_guard: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_count_id uuid, p_guard jsonb) returns void */
      check_count_order_guard: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_movement_id uuid, p_note text, p_actor uuid) returns uuid */
      classify_cash_movement_as_capital: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_note text, p_actor uuid) returns uuid */
      clear_period_lock: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_account text, p_as_of date, p_statement_balance_fils bigint, p_clear_movement_ids uuid[], p_note text, p_actor uuid) returns uuid */
      complete_bank_reconciliation: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_item uuid, p_date date) returns TABLE(restatement_id uuid, rate_fils numeric) */
      covering_restatement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** () returns date */
      current_lock_through: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_id uuid) returns uuid */
      delete_balance_check: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_id uuid) returns void */
      delete_bank_reconciliation: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_expense_id uuid, p_actor uuid) returns uuid */
      delete_expense_with_audit: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_id uuid) returns void */
      delete_opening_balance: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_id uuid) returns void */
      delete_owner_capital: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_settlement_id uuid) returns void */
      delete_settlement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_payment_id uuid) returns void */
      delete_settlement_payment: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_row jsonb, p_cols text) returns date */
      earliest_date_in: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_channel text, p_fee_kind text) returns boolean */
      fee_is_additional_to_accrual: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** () returns boolean */
      is_owner: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** () returns boolean */
      is_pos_manager: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_platform_id uuid, p_date date) returns TABLE(commission_bps integer, fixed_fee_fils bigint) */
      platform_rate_on: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_closing_id uuid, p_report_date date, p_cash_in_fils bigint, p_settlements jsonb, p_actor uuid) returns void */
      post_closing_effects: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_platform_id uuid, p_period_from date, p_period_to date, p_note text, p_actor uuid) returns uuid */
      recompute_platform_commission: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_usage_id uuid) returns void */
      recompute_usage_restatement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_account text, p_occurred_on date, p_actual_fils bigint, p_affects_pl boolean, p_note text, p_actor uuid) returns uuid */
      record_balance_check: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_account text, p_effective_on date, p_amount_fils bigint, p_note text, p_actor uuid) returns uuid */
      record_opening_balance: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_kind text, p_account text, p_amount_fils bigint, p_occurred_on date, p_note text, p_actor uuid) returns uuid */
      record_owner_capital: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_id uuid, p_actor uuid) returns integer */
      reverse_commission_recompute: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_id uuid, p_actor uuid) returns uuid */
      reverse_cost_restatement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_count_id uuid) returns void */
      revert_count_stock: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_commit boolean, p_actor uuid DEFAULT NULL::uuid, p_channel text DEFAULT NULL::text, p_platform text DEFAULT NULL::text) returns SETOF settlement_allocation_plan */
      run_settlement_allocation_backfill: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_count_id uuid, p_decided_by uuid, p_receipt_order jsonb) returns void */
      save_count_receipt_order: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_locked_through date, p_note text, p_actor uuid) returns uuid */
      set_period_lock: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** () returns TABLE(channel text, accrued_fils bigint, retired_fils bigint, outstanding_fils bigint, unplaced_payments_fils bigint) */
      settlement_receivable_summary: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_amount_fils bigint, p_occurred_on date, p_note text, p_actor uuid) returns uuid */
      transfer_register_to_bank: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_payment_id uuid) returns integer */
      unallocate_settlement_payment: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_movement_id uuid) returns void */
      unclear_cash_movement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_closing_id uuid, p_figures jsonb, p_expected_fils bigint, p_variance_fils bigint, p_delivery_lines jsonb, p_repost boolean, p_cash_in_fils bigint, p_settlements jsonb, p_actor uuid) returns uuid */
      update_daily_closing_with_effects: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_expense_id uuid, p_recognised_on date, p_due_on date, p_paid_on date, p_method text, p_account text, p_note text, p_total_fils bigint, p_lines jsonb, p_movement_reason text, p_actor uuid) returns uuid */
      update_expense_with_movement: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_purchase_id uuid, p_supplier_id uuid, p_purchased_on date, p_is_paid boolean, p_paid_method text, p_paid_on date, p_due_date date, p_total_fils bigint, p_lines jsonb, p_edited_on date, p_actor uuid, p_set_effective_at boolean, p_effective_at timestamp with time zone) returns uuid */
      update_purchase_with_effects: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
      /** (p_closing_id uuid, p_delivery_lines jsonb) returns void */
      write_closing_delivery_lines: {
        Args: Record<string, unknown>;
        Returns: unknown;
      };
    };
    Enums: {
      expiry_mode: "required" | "optional" | "not_needed";
      review_status: "ordered" | "approved" | "needs_review" | "voided";
      user_role: "owner" | "worker" | "pos_manager";
    };
  };
}

/** Row type of a table or view, e.g. `Tables<"expenses">`. */
export type Tables<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Row"];

/** Insert type of a table, e.g. `InsertTable<"expenses">`. */
export type InsertTable<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Insert"];

/** Update type of a table, e.g. `UpdateTable<"expenses">`. */
export type UpdateTable<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Update"];
