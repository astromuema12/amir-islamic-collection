-- ============================================================================
-- Security hardening: restricted RLS role + helper functions
-- Run after schema migrations and after `npm run db:enable-rls`.
-- Idempotent: safe to run repeatedly.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Two-factor authentication secret (nullable, only set after setup starts)
-- ---------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_secret text;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2. Restricted application role
--
-- `neondb_owner` has BYPASSRLS, so policies are decorative while queries run
-- as that role. The app instead switches to `app_rls` (no BYPASSRLS) for the
-- duration of each `withRLS` transaction. Row level security then applies.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rls') THEN
    CREATE ROLE app_rls NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint

ALTER ROLE app_rls NOLOGIN NOINHERIT NOBYPASSRLS;
--> statement-breakpoint

-- Allow the current migration/owner role (and therefore the app connection
-- pool, which authenticates as this role) to SET ROLE app_rls.
GRANT app_rls TO CURRENT_USER;
--> statement-breakpoint

CREATE SCHEMA IF NOT EXISTS app;
--> statement-breakpoint

GRANT USAGE ON SCHEMA public TO app_rls;
--> statement-breakpoint
GRANT USAGE ON SCHEMA app TO app_rls;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_rls;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_rls;
--> statement-breakpoint
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO app_rls;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_rls;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_rls;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 3. Cross-owner stock adjustment
--
-- Checkout decrements stock on products owned by other users, and cancelling
-- an order restores it. Those writes must not require granting buyers a
-- general UPDATE policy on products. This SECURITY DEFINER function performs
-- the single, guarded operation instead and is the only cross-owner write the
-- restricted role is allowed to make.
--
--   p_quantity_delta < 0  -> sell `abs(delta)` units (increments sales_count)
--   p_quantity_delta > 0  -> restock `delta` units (leaves sales_count alone)
--
-- Returns true when the adjustment was applied, false when the stock guard
-- failed.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS app.adjust_product_stock(uuid, integer);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.adjust_product_stock(
  p_product_id uuid,
  p_quantity_delta integer
) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public
  AS $$
DECLARE
  v_stock integer;
BEGIN
  IF p_quantity_delta = 0 THEN
    RETURN false;
  END IF;

  UPDATE products
     SET stock = stock + p_quantity_delta,
         sales_count = CASE
           WHEN p_quantity_delta < 0
             THEN GREATEST(0, sales_count - p_quantity_delta)
           ELSE sales_count
         END,
         updated_at = now()
   WHERE id = p_product_id
     AND stock + p_quantity_delta >= 0
  RETURNING stock INTO v_stock;

  RETURN v_stock IS NOT NULL;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app.adjust_product_stock(uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.adjust_product_stock(uuid, integer) TO app_rls;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 4. Order visibility helpers
--
-- `orders_select`, `order_items_select` and `orders_update` used to reference
-- each other inside their policy expressions. That mutual reference causes
-- "infinite recursion detected in policy" once RLS is actually enforced (the
-- owner role's BYPASSRLS masked it). These SECURITY DEFINER helpers perform
-- the cross-table check once, without re-entering the policies.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.order_visible_to_current_user(p_order_id uuid)
RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $$
    SELECT EXISTS (
      SELECT 1
      FROM orders o
      WHERE o.id = p_order_id
        AND (
          o.user_id = app.current_user_id()
          OR app.is_admin()
          OR EXISTS (
            SELECT 1
            FROM order_items oi
            JOIN products p ON p.id = oi.product_id
            WHERE oi.order_id = o.id
              AND p.seller_id = app.current_user_id()
          )
        )
    );
  $$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app.order_visible_to_current_user(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.order_visible_to_current_user(uuid) TO app_rls;
--> statement-breakpoint

DROP POLICY IF EXISTS orders_select ON orders;
--> statement-breakpoint
CREATE POLICY orders_select ON orders FOR SELECT
  USING (app.order_visible_to_current_user(id));
--> statement-breakpoint

DROP POLICY IF EXISTS orders_update ON orders;
--> statement-breakpoint
CREATE POLICY orders_update ON orders FOR UPDATE
  USING (app.order_visible_to_current_user(id));
--> statement-breakpoint

DROP POLICY IF EXISTS order_items_select ON order_items;
--> statement-breakpoint
CREATE POLICY order_items_select ON order_items FOR SELECT
  USING (app.order_visible_to_current_user(order_id));
--> statement-breakpoint

-- Mutations on order items stay restricted to the buyer/admin, not sellers.
CREATE OR REPLACE FUNCTION app.order_owned_by_current_user(p_order_id uuid)
RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $$
    SELECT EXISTS (
      SELECT 1
      FROM orders o
      WHERE o.id = p_order_id
        AND app.is_owner_or_admin(o.user_id)
    );
  $$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app.order_owned_by_current_user(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.order_owned_by_current_user(uuid) TO app_rls;
--> statement-breakpoint

DROP POLICY IF EXISTS order_items_insert ON order_items;
--> statement-breakpoint
CREATE POLICY order_items_insert ON order_items FOR INSERT
  WITH CHECK (app.order_owned_by_current_user(order_id));
--> statement-breakpoint

DROP POLICY IF EXISTS order_items_update ON order_items;
--> statement-breakpoint
CREATE POLICY order_items_update ON order_items FOR UPDATE
  USING (app.order_owned_by_current_user(order_id));

