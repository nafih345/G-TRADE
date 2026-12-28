-- Read-only check of the assumptions behind inventory migrations 0008 / 0009 (opening stock lines).
-- Run it ONLY on a restored copy, with psql, in a database whose name starts with "precheck_":
--
--   psql -X -h 127.0.0.1 -p 5432 -U postgres -d precheck_opening_stock -f precheck_opening_stock_backfill.sql
--
-- It stops before reading any business data unless the server is on this machine AND the database has
-- that name. The name is the real protection: on the production server itself, "localhost" IS live.
-- Everything runs in one READ ONLY transaction that ends in ROLLBACK. If a guard stops it, PostgreSQL
-- refuses every later statement of that transaction, even when the file is pasted by hand.
-- Works on a copy taken before or after migration 0007 / 0008.
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';

\echo '== 0. Where am I connected? (server_address empty = local socket)'
SELECT current_database() AS database, inet_server_addr() AS server_address, inet_server_port() AS port,
       current_user AS db_user, split_part(version(), ' ', 2) AS postgres, pg_postmaster_start_time() AS server_started,
       current_setting('transaction_read_only') AS read_only;

DO $$
BEGIN
  IF current_database() NOT LIKE 'precheck\_%' THEN
    RAISE EXCEPTION 'STOP: database "%" is not a precheck_ copy. Nothing was read.', current_database();
  END IF;
  IF inet_server_addr() IS NOT NULL AND NOT (inet_server_addr() <<= '127.0.0.0/8' OR inet_server_addr() = '::1') THEN
    RAISE EXCEPTION 'STOP: server % is not this machine. Nothing was read.', inet_server_addr();
  END IF;
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'STOP: this transaction is not read-only. Nothing was read.';
  END IF;
END $$;

\echo '== 1. Inventory migrations already applied on the source of this copy'
SELECT name, applied FROM django_migrations WHERE app = 'inventory' AND name >= '0005' ORDER BY id;

\echo '== 2. One row per posted opening stock entry. REVIEW = a person must look at it; reasons says why.'
\echo '      Migration 0009 applies the same rules: it corrects and completes an entry when OK, and locks it when REVIEW.'
WITH batch AS (
  -- warehouse_id and status only exist from 0007 on, hence to_jsonb
  SELECT b.id, b.tenant_id, b.batch_number, b.created_at, b.is_deleted, b.product_count, b.total_quantity, b.total_value,
         to_jsonb(b) ->> 'warehouse_id' AS warehouse_id
  FROM inventory_openingstockbatch b
  WHERE COALESCE(to_jsonb(b) ->> 'status', 'POSTED') <> 'DRAFT'
), raw AS (
  -- straight from the ledger, no joins: the figure rows_checked has to equal
  SELECT reference_id AS batch_id,
         COUNT(*) FILTER (WHERE source_type = 'OPENING_STOCK' AND NOT is_deleted) AS ledger_rows,
         COUNT(*) FILTER (WHERE source_type = 'OPENING_STOCK' AND is_deleted) AS deleted_rows,
         COUNT(*) FILTER (WHERE source_type IS DISTINCT FROM 'OPENING_STOCK') AS other_source_rows
  FROM inventory_stockledger WHERE reference_id IS NOT NULL GROUP BY reference_id
), led AS (
  -- every relevant ledger row, kept even when its product or warehouse no longer exists
  SELECT b.id AS batch_id, l.product_id, l.warehouse_id, l.quantity, l.unit_cost, p.cost_price,
         p.id IS NULL AS product_missing,
         w.id IS NULL AS warehouse_missing,
         (l.tenant_id IS DISTINCT FROM b.tenant_id
          OR (p.id IS NOT NULL AND p.tenant_id IS DISTINCT FROM b.tenant_id)
          OR (w.id IS NOT NULL AND w.tenant_id IS DISTINCT FROM b.tenant_id)) AS cross_client,
         (b.warehouse_id IS NOT NULL AND l.warehouse_id::text IS DISTINCT FROM b.warehouse_id) AS other_warehouse,
         (l.quantity <= 0 OR l.transaction_type IS DISTINCT FROM 'IN') AS reversal
  FROM batch b
  JOIN inventory_stockledger l ON l.reference_id = b.id AND l.source_type = 'OPENING_STOCK' AND NOT l.is_deleted
  LEFT JOIN products_product p ON p.id = l.product_id
  LEFT JOIN company_warehouse w ON w.id = l.warehouse_id
), by_row AS (
  SELECT batch_id, COUNT(*) AS rows_checked,
         COUNT(DISTINCT warehouse_id) AS warehouses,
         COUNT(*) FILTER (WHERE product_missing) AS rows_missing_product,
         COUNT(*) FILTER (WHERE warehouse_missing) AS rows_missing_warehouse,
         COUNT(*) FILTER (WHERE cross_client) AS cross_client_rows,
         COUNT(*) FILTER (WHERE other_warehouse) AS rows_other_warehouse,
         COUNT(*) FILTER (WHERE unit_cost IS NULL) AS rows_without_cost,
         COUNT(*) FILTER (WHERE reversal) AS reversal_rows
  FROM led GROUP BY batch_id
), item AS (
  SELECT batch_id, product_id, SUM(quantity) AS qty,
         SUM(quantity) * COALESCE(MIN(unit_cost), MIN(cost_price)) AS val,
         COUNT(unit_cost) = 0 AS cost_all_missing,
         COUNT(unit_cost) BETWEEN 1 AND COUNT(*) - 1 AS cost_partly_missing,
         COUNT(DISTINCT unit_cost) > 1 AS cost_mixed,
         COALESCE(BOOL_OR(unit_cost <> cost_price), FALSE) AS cost_changed
  FROM led GROUP BY batch_id, product_id
), by_item AS (
  SELECT batch_id, COUNT(*) AS ledger_items, SUM(qty) AS ledger_units, SUM(val) AS ledger_value, MIN(qty) AS smallest_qty,
         COUNT(*) FILTER (WHERE cost_all_missing) AS items_cost_all_missing,
         COUNT(*) FILTER (WHERE cost_partly_missing) AS items_cost_partly_missing,
         COUNT(*) FILTER (WHERE cost_mixed) AS items_mixed_cost,
         COUNT(*) FILTER (WHERE cost_changed) AS cost_changed_since
  FROM item GROUP BY batch_id
), jr AS (
  SELECT j.reference_id AS batch_id, SUM(j.total_amount) AS journal_total,
         COUNT(*) FILTER (WHERE j.tenant_id IS DISTINCT FROM b.tenant_id) AS cross_client_journals
  FROM financial_journalentry j JOIN batch b ON b.id = j.reference_id
  WHERE j.source_module = 'inventory' AND j.source_event = 'opening_stock' AND j.status = 'POSTED'
    AND NOT j.is_reversal AND NOT j.is_deleted
  GROUP BY j.reference_id
), s AS (
  SELECT b.tenant_id, b.batch_number, b.created_at, b.is_deleted AS entry_deleted,
         b.product_count AS posted_items, COALESCE(i.ledger_items, 0) AS ledger_items,
         b.total_quantity AS posted_units, COALESCE(i.ledger_units, 0) AS ledger_units,
         b.total_value AS posted_value, ROUND(COALESCE(i.ledger_value, 0), 2) AS ledger_value,
         jr.journal_total, COALESCE(jr.cross_client_journals, 0) AS cross_client_journals,
         COALESCE(raw.ledger_rows, 0) AS ledger_rows, COALESCE(r.rows_checked, 0) AS rows_checked,
         COALESCE(r.warehouses, 0) AS warehouses,
         COALESCE(r.rows_other_warehouse, 0) AS rows_other_warehouse,
         COALESCE(r.rows_missing_product, 0) AS rows_missing_product,
         COALESCE(r.rows_missing_warehouse, 0) AS rows_missing_warehouse,
         COALESCE(r.cross_client_rows, 0) AS cross_client_rows,
         COALESCE(r.reversal_rows, 0) AS reversal_rows,
         COALESCE(r.rows_without_cost, 0) AS rows_without_cost,
         COALESCE(i.items_cost_all_missing, 0) AS items_cost_all_missing,
         COALESCE(i.items_cost_partly_missing, 0) AS items_cost_partly_missing,
         COALESCE(i.items_mixed_cost, 0) AS items_mixed_cost,
         COALESCE(i.smallest_qty, 0) AS smallest_qty,
         COALESCE(raw.deleted_rows, 0) AS deleted_rows,
         COALESCE(raw.other_source_rows, 0) AS other_source_rows,
         COALESCE(i.cost_changed_since, 0) AS cost_changed_since
  FROM batch b
  LEFT JOIN raw ON raw.batch_id = b.id
  LEFT JOIN by_row r ON r.batch_id = b.id
  LEFT JOIN by_item i ON i.batch_id = b.id
  LEFT JOIN jr ON jr.batch_id = b.id
), judged AS (
  SELECT s.*,
         CONCAT_WS('; ',
           CASE WHEN ledger_rows = 0 THEN 'no opening stock rows in the ledger' END,
           CASE WHEN rows_checked <> ledger_rows THEN 'not every ledger row was checked' END,
           CASE WHEN ledger_items IS DISTINCT FROM posted_items THEN 'item count differs' END,
           CASE WHEN ledger_units IS DISTINCT FROM posted_units THEN 'units differ' END,
           CASE WHEN ledger_value IS DISTINCT FROM posted_value THEN 'value differs' END,
           CASE WHEN rows_missing_product > 0 THEN 'product record missing' END,
           CASE WHEN rows_missing_warehouse > 0 THEN 'warehouse record missing' END,
           CASE WHEN warehouses > 1 THEN 'several warehouses' END,
           CASE WHEN rows_other_warehouse > 0 THEN 'ledger warehouse is not the entry warehouse' END,
           CASE WHEN cross_client_rows > 0 THEN 'belongs to another client' END,
           CASE WHEN reversal_rows > 0 THEN 'reversal or negative rows' END,
           CASE WHEN ledger_rows > 0 AND smallest_qty <= 0 THEN 'an item nets to zero or less' END,
           CASE WHEN items_cost_all_missing > 0 THEN 'items with no unit cost' END,
           CASE WHEN items_cost_partly_missing > 0 THEN 'items with some unit costs missing' END,
           CASE WHEN items_mixed_cost > 0 THEN 'items with several unit costs' END,
           CASE WHEN deleted_rows > 0 THEN 'has deleted ledger rows' END,
           CASE WHEN other_source_rows > 0 THEN 'has ledger rows of another source' END,
           CASE WHEN cross_client_journals > 0 THEN 'journal belongs to another client'
                WHEN journal_total IS NULL AND posted_value <> 0 THEN 'no journal'
                WHEN COALESCE(journal_total, 0) <> posted_value THEN 'journal differs' END
         ) AS reasons
  FROM s
)
SELECT CASE WHEN reasons = '' THEN 'OK' ELSE 'REVIEW' END AS verdict,
       judged.*
FROM judged ORDER BY tenant_id, batch_number;

SELECT to_regclass('inventory_openingstockline') IS NOT NULL AS has_lines \gset
\if :has_lines
\echo '== 3. Entries whose existing lines disagree with the ledger (none = good)'
WITH led AS (
  SELECT l.reference_id AS batch_id, l.product_id, SUM(l.quantity) AS qty, MIN(l.unit_cost) AS min_cost,
         MAX(l.unit_cost) AS max_cost, COUNT(*) FILTER (WHERE l.unit_cost IS NULL) AS rows_without_cost
  FROM inventory_stockledger l
  WHERE l.source_type = 'OPENING_STOCK' AND NOT l.is_deleted
    AND EXISTS (SELECT 1 FROM inventory_openingstockline x WHERE x.batch_id = l.reference_id)
  GROUP BY l.reference_id, l.product_id
), ln AS (
  SELECT l.batch_id, l.product_id, SUM(l.quantity) AS qty, MIN(l.unit_cost) AS min_cost, MAX(l.unit_cost) AS max_cost,
         SUM(l.quantity * l.unit_cost) AS val,
         BOOL_OR(l.tenant_id IS DISTINCT FROM b.tenant_id) AS cross_client,
         COALESCE(BOOL_OR(l.data -> '_backfilled' = 'true'::jsonb), FALSE) AS first_0008
  FROM inventory_openingstockline l JOIN inventory_openingstockbatch b ON b.id = l.batch_id
  WHERE NOT l.is_deleted
  GROUP BY l.batch_id, l.product_id
), cmp AS (
  SELECT COALESCE(ln.batch_id, led.batch_id) AS batch_id, ln.val, led.qty * led.min_cost AS ledger_val,
         ln.batch_id IS NULL AND led.qty <> 0 AS line_missing,   -- a removed item nets to 0: not missing
         led.batch_id IS NULL AS ledger_missing,
         ln.batch_id IS NOT NULL AND led.batch_id IS NOT NULL AND ln.qty <> led.qty AS qty_differs,
         ln.batch_id IS NOT NULL AND led.batch_id IS NOT NULL
           AND COALESCE(led.min_cost <> ln.min_cost OR led.max_cost <> ln.max_cost
                        OR led.min_cost <> led.max_cost, FALSE) AS cost_differs,
         ln.batch_id IS NOT NULL AND COALESCE(led.rows_without_cost, 0) > 0 AS cost_unproven,
         COALESCE(ln.cross_client, FALSE) AS cross_client,
         COALESCE(ln.first_0008, FALSE) AS first_0008
  FROM ln FULL JOIN led ON led.batch_id = ln.batch_id AND led.product_id = ln.product_id
)
SELECT b.tenant_id, b.batch_number, b.revision AS edits,
       COUNT(*) FILTER (WHERE line_missing) AS items_without_line,
       COUNT(*) FILTER (WHERE ledger_missing) AS lines_without_ledger,
       COUNT(*) FILTER (WHERE qty_differs) AS qty_differs,
       COUNT(*) FILTER (WHERE cost_differs) AS cost_differs,
       COUNT(*) FILTER (WHERE cost_unproven) AS ledger_cost_missing,
       COUNT(*) FILTER (WHERE cross_client) AS cross_client_lines,
       COUNT(*) FILTER (WHERE first_0008) AS from_first_0008,
       SUM(val) AS lines_value, SUM(ledger_val) AS ledger_value, b.total_value AS posted_value,
       CASE WHEN b.revision > 0 THEN 'EDITED SINCE: review the journal too' ELSE 'not edited: see section 2' END AS note
FROM cmp JOIN inventory_openingstockbatch b ON b.id = cmp.batch_id
GROUP BY b.id
HAVING BOOL_OR(line_missing OR ledger_missing OR qty_differs OR cost_differs OR cost_unproven OR cross_client)
ORDER BY b.tenant_id, b.batch_number;

\echo '== 4. How the existing lines came to be (0008, 0009, or empty = saved or edited by a user)'
SELECT CASE WHEN data ? '_backfill_created' THEN '0009' WHEN data ? '_backfilled' THEN '0008' END AS written_by, COUNT(DISTINCT batch_id) AS entries,
       COUNT(*) AS lines FROM inventory_openingstockline GROUP BY 1 ORDER BY 1;
\else
\echo '== 3-4. No opening stock lines table on this copy: 0007 / 0008 have not run there.'
\endif

\echo '== 5. Entries that make migration 0008 STOP (it changes nothing then): a product MRP that is not a plain'
\echo '      number, or a missing warehouse. Correct those records before migrating (none = good; ignore after 0008).'
SELECT DISTINCT b.tenant_id, b.batch_number, l.product_id, left(p.extra_data ->> 'mrp', 40) AS mrp,
       w.id IS NULL AS warehouse_missing
FROM inventory_openingstockbatch b
JOIN inventory_stockledger l ON l.reference_id = b.id AND l.source_type = 'OPENING_STOCK' AND NOT l.is_deleted
JOIN products_product p ON p.id = l.product_id
LEFT JOIN company_warehouse w ON w.id = l.warehouse_id
WHERE w.id IS NULL
   OR jsonb_typeof(p.extra_data) NOT IN ('object', 'null')
   OR COALESCE(p.extra_data ->> 'mrp', '') !~ '^\s*([+-]?\d{1,10}(\.\d*)?)?\s*$'
ORDER BY 1, 2, 3;

ROLLBACK;
\echo '== Finished. Nothing was written.'
