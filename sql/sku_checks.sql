/* ============================================================================
   sku_checks.sql — checks for the SKU normalization fix (Dec 2026)

   PART A and PART C are READ-ONLY (SELECT only). Run them BEFORE and AFTER.
   PART B makes BACKUP COPIES (creates new tables, changes nothing else).
   Run each part in the database written in its header.
   ============================================================================ */


/* ============================================================================
   PART A — READ-ONLY, BEFORE deploy
   ============================================================================ */

-- A1. [db_tpstechautomata] Collation of InternalProducts.SKU_ID.
--     "_CI_" in the name = SKU comparisons ignore case (the code now assumes this).
SELECT c.name AS column_name, c.collation_name
FROM sys.columns c
WHERE c.object_id = OBJECT_ID('dbo.InternalProducts') AND c.name = 'SKU_ID';

-- A2. [db_tpstechautomata] Rows that look broken by the old cleaning:
--     start with "." "-" "+" or still contain non-ASCII characters.
SELECT SKU_ID, Title, PP, SP, isActive, isInStock, LastBillDate, ManualPP_UpdatedAt, UpdatedAt
FROM InternalProducts
WHERE SKU_ID LIKE '[.+-]%'
   OR SKU_ID COLLATE Latin1_General_100_BIN2 LIKE N'%[^ -~]%'
ORDER BY SKU_ID;

-- A3. [db_tpstechautomata] The known example: every 1800H row.
SELECT SKU_ID, Title, PP, SP, isActive, isInStock, LastBillDate, ManualPP_UpdatedAt
FROM InternalProducts
WHERE SKU_ID LIKE '%1800H%'
ORDER BY SKU_ID;

-- A4. [db_tpstechautomata] Alerts that point at the broken-looking rows
--     (these are deleted together with the old row in apply mode).
SELECT a.SKU_ID, a.AlertType, COUNT(*) AS alerts
FROM InsightAlerts a
WHERE a.SKU_ID LIKE '[.+-]%'
GROUP BY a.SKU_ID, a.AlertType
ORDER BY a.SKU_ID;

-- A5. [db_tpstechautomata] Totals (write these down; compare after the clean-up).
SELECT (SELECT COUNT(*) FROM InternalProducts) AS internal_products,
       (SELECT COUNT(*) FROM InsightAlerts)    AS insight_alerts;

-- !! A6 and A7 run in db_Zoho_AMZ_API, A8 runs in db_returns. Azure SQL has no
-- !! "USE <db>": pick the database in the SSMS dropdown before running them.
-- A6. [db_Zoho_AMZ_API] Bill statuses in use.
--     Counted for PP: paid, partially_paid, open, overdue.
--     NOT counted: pending_approval, draft, rejected, void / cancelled.
--     If a status shows up that is in neither list (e.g. "approved"), tell the tech team.
SELECT col_status, COUNT(*) AS bills, MAX(col_date) AS latest_bill
FROM [dbo].[vw_Zoho_Bills_Data]
GROUP BY col_status
ORDER BY bills DESC;

-- A7. [Zoho DB] Zoho SKUs with non-ASCII characters, and "-OLD" items.
SELECT DISTINCT col_Zoho_SKU
FROM [dbo].[vw_Zoho_Bills_Data]
WHERE col_Zoho_SKU COLLATE Latin1_General_100_BIN2 LIKE N'%[^ -~]%'
   OR col_Zoho_SKU LIKE '%-OLD';

-- A8. [db_returns] Shopify SKUs with non-ASCII characters or spaces at the ends.
--     UNICODE() of the first character helps to see what is hidden there.
SELECT sku, UNICODE(LEFT(sku, 1)) AS first_char_code, LEN(sku) AS len, DATALENGTH(sku) AS bytes,
       is_enabled, in_stock, price
FROM [dbo].[vw_Shopify_Product_SKUs]
WHERE sku COLLATE Latin1_General_100_BIN2 LIKE N'%[^ -~]%'
   OR sku LIKE ' %' OR sku LIKE '% '
ORDER BY sku;


/* ============================================================================
   PART B — BACKUP (run right before deploy). Creates copies, changes nothing else.
   [db_tpstechautomata] Needs CREATE TABLE permission (db_ddladmin / db_owner).
   If you don't have it: ask someone who does to run it, OR rely on Azure SQL
   point-in-time restore and write down the exact time (UTC) before setting
   SKU_MIGRATION_MODE=apply.
   ============================================================================ */

-- SELECT * INTO dbo.InternalProducts_bak_20261202 FROM dbo.InternalProducts;
-- SELECT * INTO dbo.InsightAlerts_bak_20261202    FROM dbo.InsightAlerts;
-- -- check the copies have the same counts as A5:
-- SELECT (SELECT COUNT(*) FROM dbo.InternalProducts_bak_20261202) AS ip_bak,
--        (SELECT COUNT(*) FROM dbo.InsightAlerts_bak_20261202)    AS alerts_bak;


/* ============================================================================
   PART C — READ-ONLY, AFTER deploy + clean-up (SKU_MIGRATION_MODE=apply, then off)
   [db_tpstechautomata]
   ============================================================================ */

-- C1. Re-run A2, A3, A4, A5. Expected:
--     - A2: no ".1800H..." style rows; only SKUs that really contain ™ etc.
--     - A3: KP.1800H.001 (SP 3849) and KP.1800H.001-OEM (SP 2299) and the real
--           suffix SKUs, no ".1800H..." rows
--     - A4: no rows
--     - A5: internal_products = before - deleted rows (see the sync log line
--           "Clean-up applied — ... old rows deleted: N, alerts deleted: M")

-- C2. Alerts whose SKU no longer exists in InternalProducts (should be none).
--     NO_LISTING alerts are left out on purpose: they are competitor products
--     TPS does not list in Shopify, so they are never in InternalProducts.
SELECT a.SKU_ID, a.AlertType, COUNT(*) AS alerts
FROM InsightAlerts a
LEFT JOIN InternalProducts ip ON ip.SKU_ID = a.SKU_ID
WHERE ip.SKU_ID IS NULL
  AND a.AlertType <> 'NO_LISTING'
GROUP BY a.SKU_ID, a.AlertType
ORDER BY a.SKU_ID;

-- C3. Rows removed by the clean-up (compare with the backup).
SELECT b.SKU_ID, b.PP, b.SP, b.ManualPP_UpdatedAt
FROM dbo.InternalProducts_bak_20261202 b
LEFT JOIN dbo.InternalProducts ip ON ip.SKU_ID = b.SKU_ID
WHERE ip.SKU_ID IS NULL
ORDER BY b.SKU_ID;

-- C4. Competitor prices now matching the fixed SKUs.
SELECT ip.SKU_ID, cp.StoreName, cp.CompetitorPrice, cp.StockStatus, cp.ScrapedAt
FROM InternalProducts ip
JOIN CompetitorPrices cp ON cp.SKU = ip.SKU_ID
WHERE ip.SKU_ID LIKE '%1800H%'
ORDER BY ip.SKU_ID, cp.StoreName;


/* ============================================================================
   ROLLBACK (only if something is wrong; tell the tech team first)
   [db_tpstechautomata]
   ============================================================================ */
-- 1. Redeploy the previous code (files in _backup_before_sku_fix_20261202).
-- 2. Restore the data:
-- BEGIN TRAN;
--   DELETE FROM dbo.InsightAlerts;
--   INSERT INTO dbo.InsightAlerts SELECT * FROM dbo.InsightAlerts_bak_20261202;      -- if InsightAlerts has an IDENTITY column use SET IDENTITY_INSERT + a column list
--   DELETE FROM dbo.InternalProducts;
--   INSERT INTO dbo.InternalProducts SELECT * FROM dbo.InternalProducts_bak_20261202; -- same note for IDENTITY columns
-- COMMIT;
