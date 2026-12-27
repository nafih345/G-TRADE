-- Read-only check of the assumptions behind inventory migrations 0008 / 0009 (opening stock lines).
-- Run it ONLY on a restored copy, with psql, in a database whose name starts with "precheck_":
--
--   psql -X -h 127.0.0.1 -p 5432 -U postgres -d precheck_opening_stock -f precheck_opening_stock_backfill.sql
--
-- It stops before reading any business data unless the server is on this machine AND the database has
-- that name. The name is the real protection: on the production server itself, "localhost" IS live.
-- Works on a copy taken before or after migration 0007 / 0008.
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET statement_timeout = '60s';

\echo '== 0. Where am I connected? (server_address empty = local socket)'
SELECT current_database() AS database, inet_server_addr() AS server_address, inet_server_port() AS port,
       current_user AS db_user, split_part(version(), ' ', 2) AS postgres, pg_postmaster_start_time() AS server_started;

DO $$
BEGIN
  IF current_database() NOT LIKE 'precheck\_%' THEN
    RAISE EXCEPTION 'STOP: database "%" is not a precheck_ copy. Nothing was read.', current_database();
  END IF;
  IF inet_server_addr() IS NOT NULL AND NOT (inet_server_addr() <<= '127.0.0.0/8' OR inet_server_addr() = '::1') THEN
    RAISE EXCEPTION 'STOP: server % is not this machine. Nothing was read.', inet_server_addr();
  END IF;
END $$;

\echo '== 1. Inventory migrations already applied on the source of this copy'
SELECT name, applied FROM django_migrations WHERE app = 'inventory' AND name >= '0005' ORDER BY id;

\echo '== 2. One row per posted opening stock entry. verdict OK = 0008 can rebuild it.'
WITH led AS (
  SELECT b.id AS batch_id, l.product_id, SUM(l.quantity) AS qty,
         SUM(l.quantity) * COALESCE(MIN(l.unit_cost), MIN(p.cost_price)) AS val,
         BOOL_AND(l.unit_cost IS NULL) AS no_cost,
         COUNT(DISTINCT l.unit_cost) > 1 AS mixed_cost,
         COUNT(*) FILTER (WHERE l.quantity <= 0 OR l.transaction_type <> 'IN') AS reversal_rows,
         BOOL_OR(l.tenant_id <> b.tenant_id OR p.tenant_id <> b.tenant_id OR w.tenant_id <> b.tenant_id) AS foreign_row,
         BOOL_OR(p.cost_price IS DISTINCT FROM l.unit_cost) AS cost_changed
  FROM inventory_openingstockbatch b
  JOIN inventory_stockledger l ON l.reference_id = b.id AND l.source_type = 'OPENING_STOCK' AND NOT l.is_deleted
  JOIN products_product p ON p.id = l.product_id
  JOIN company_warehouse w ON w.id = l.warehouse_id
  GROUP BY b.id, l.product_id
), wh AS (
  SELECT reference_id AS batch_id, COUNT(DISTINCT warehouse_id) AS warehouses
  FROM inventory_stockledger WHERE source_type = 'OPENING_STOCK' AND NOT is_deleted GROUP BY 1
), jr AS (
  SELECT reference_id AS batch_id, SUM(total_amount) AS journal_total
  FROM financial_journalentry
  WHERE source_event = 'opening_stock' AND status = 'POSTED' AND NOT is_reversal AND NOT is_deleted GROUP BY 1
), s AS (
  SELECT b.tenant_id, b.batch_number, b.created_at, b.product_count AS posted_items, COUNT(led.product_id) AS ledger_items,
         b.total_quantity AS posted_units, COALESCE(SUM(led.qty), 0) AS ledger_units,
         b.total_value AS posted_value, COALESCE(SUM(led.val), 0) AS ledger_value, MAX(jr.journal_total) AS journal_total,
         COALESCE(MAX(wh.warehouses), 0) AS warehouses, COUNT(*) FILTER (WHERE led.no_cost) AS items_without_cost,
         COUNT(*) FILTER (WHERE led.mixed_cost) AS items_mixed_cost, COALESCE(SUM(led.reversal_rows), 0) AS reversal_rows,
         COUNT(*) FILTER (WHERE led.foreign_row) AS cross_client_items, COALESCE(MIN(led.qty), 0) AS smallest_qty,
         COUNT(*) FILTER (WHERE led.cost_changed) AS cost_changed_since
  FROM inventory_openingstockbatch b
  LEFT JOIN led ON led.batch_id = b.id LEFT JOIN wh ON wh.batch_id = b.id LEFT JOIN jr ON jr.batch_id = b.id
  WHERE COALESCE(to_jsonb(b) ->> 'status', 'POSTED') <> 'DRAFT'
  GROUP BY b.id
)
SELECT CASE WHEN ledger_items = posted_items AND ledger_units = posted_units AND round(ledger_value, 2) = posted_value
             AND warehouses = 1 AND items_mixed_cost = 0 AND cross_client_items = 0 AND smallest_qty > 0
            THEN 'OK' ELSE 'REVIEW' END AS verdict,
       CASE WHEN COALESCE(journal_total, 0) = posted_value THEN 'OK' ELSE 'CHECK' END AS journal, *
FROM s ORDER BY tenant_id, batch_number;

SELECT to_regclass('inventory_openingstockline') IS NOT NULL AS has_lines \gset
\if :has_lines
\echo '== 3. Lines that already exist: entries where they disagree with the ledger (none = good)'
WITH led AS (
  SELECT reference_id AS batch_id, product_id, SUM(quantity) AS qty, MIN(unit_cost) AS min_cost, MAX(unit_cost) AS max_cost
  FROM inventory_stockledger WHERE source_type = 'OPENING_STOCK' AND NOT is_deleted GROUP BY 1, 2
)
SELECT b.tenant_id, b.batch_number, b.revision AS edits, COUNT(*) AS wrong_lines,
       SUM(l.quantity * l.unit_cost) AS wrong_lines_value, SUM(led.qty * led.min_cost) AS ledger_value,
       COUNT(*) FILTER (WHERE l.data -> '_backfilled' = 'true'::jsonb) AS from_first_0008,
       CASE WHEN b.revision > 0 THEN 'EDITED SINCE: review the journal too' ELSE '0009 corrects or flags it' END AS note
FROM inventory_openingstockline l
JOIN inventory_openingstockbatch b ON b.id = l.batch_id
LEFT JOIN led ON led.batch_id = l.batch_id AND led.product_id = l.product_id
WHERE NOT l.is_deleted AND (led.qty IS DISTINCT FROM l.quantity OR led.min_cost <> l.unit_cost OR led.max_cost <> l.unit_cost)
GROUP BY b.id ORDER BY b.tenant_id, b.batch_number;

\echo '== 4. How the existing lines came to be (true = first version of 0008, 2 = corrected version, empty = saved by a user)'
SELECT COALESCE(data -> '_backfilled' ->> 'v', data ->> '_backfilled') AS written_by, COUNT(DISTINCT batch_id) AS entries,
       COUNT(*) AS lines FROM inventory_openingstockline GROUP BY 1 ORDER BY 1;
\else
\echo '== 3-4. No opening stock lines table on this copy: 0007 / 0008 have not run there.'
\endif
