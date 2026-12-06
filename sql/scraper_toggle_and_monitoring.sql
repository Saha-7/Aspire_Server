-- sql/scraper_toggle_and_monitoring.sql
-- ─────────────────────────────────────────────────────────────
-- NO-DDL version: needs only SELECT + INSERT (no ALTER / CREATE / SELECT INTO).
-- Adds the two AppSettings rows used by the automated-scraping switch.
-- (The app also inserts them itself if they are missing, so this is optional,
--  but running it lets you check the result in SSMS.)
--
-- Run in SSMS against db_tpstechautomata, ONE SECTION AT A TIME.
-- Schema changes that need a DBA are in sql/later_dba_schema.sql (not needed now).
-- ─────────────────────────────────────────────────────────────


-- ═════════════════════════════════════════════════════════════
-- 0. BACKUP (no DDL): run this SELECT, then in the results grid
--    right-click → "Save Results As..." → AppSettings_before_20261204.csv
-- ═════════════════════════════════════════════════════════════
SELECT SettingKey, SettingValue, UpdatedAt, UpdatedBy FROM dbo.AppSettings ORDER BY SettingKey;


-- ═════════════════════════════════════════════════════════════
-- 1. READ-ONLY CHECKS
-- ═════════════════════════════════════════════════════════════
-- Per-category switch + frequency, and the scrape dates kept on InternalProducts
SELECT cs.CategoryName, cs.IsScrapEnabled, cs.ScrapFreqDays,
       ip.ProductCount, ip.LastScrapedAt, ip.NextScrapDueAt
FROM dbo.CategorySettings cs
LEFT JOIN (
  SELECT Category, COUNT(*) AS ProductCount,
         MAX(LastScrapedAt) AS LastScrapedAt, MAX(NextScrapDueAt) AS NextScrapDueAt
  FROM dbo.InternalProducts GROUP BY Category
) ip ON ip.Category = cs.CategoryName
ORDER BY cs.CategoryName;

-- Mapped categories the scheduler will SKIP (and log):
--   no CategorySettings row  → no ON/OFF switch in the UI
--   no InternalProducts rows → nowhere to store the scrape dates (was "due forever")
SELECT DISTINCT cm.InternalCategory,
       CASE WHEN cs.CategoryName IS NULL THEN 'no CategorySettings row' ELSE 'no InternalProducts rows' END AS Reason
FROM dbo.CategoryMappings cm
LEFT JOIN dbo.CategorySettings cs ON cs.CategoryName = cm.InternalCategory
WHERE cs.CategoryName IS NULL
   OR NOT EXISTS (SELECT 1 FROM dbo.InternalProducts ip WHERE ip.Category = cm.InternalCategory);


-- ═════════════════════════════════════════════════════════════
-- 2. AppSettings rows (INSERT only)
-- ═════════════════════════════════════════════════════════════
-- Global switch, starts OFF. Turn it on from Settings → Scraping Config.
IF NOT EXISTS (SELECT 1 FROM dbo.AppSettings WHERE SettingKey = 'AUTO_SCRAPE_ENABLED')
  INSERT INTO dbo.AppSettings (SettingKey, SettingValue, UpdatedAt, UpdatedBy)
  VALUES ('AUTO_SCRAPE_ENABLED', 'false', GETDATE(), 'sql-script');

-- Lease lock shared by scheduled and manual scraper runs ('' = free).
IF NOT EXISTS (SELECT 1 FROM dbo.AppSettings WHERE SettingKey = 'SCRAPER_LOCK')
  INSERT INTO dbo.AppSettings (SettingKey, SettingValue, UpdatedAt, UpdatedBy)
  VALUES ('SCRAPER_LOCK', '', GETDATE(), 'sql-script');

-- check
SELECT SettingKey, SettingValue, UpdatedAt, UpdatedBy FROM dbo.AppSettings
WHERE SettingKey IN ('AUTO_SCRAPE_ENABLED', 'SCRAPER_LOCK');


-- ═════════════════════════════════════════════════════════════
-- ROLLBACK (DELETE only)
-- ═════════════════════════════════════════════════════════════
-- DELETE FROM dbo.AppSettings WHERE SettingKey IN ('AUTO_SCRAPE_ENABLED', 'SCRAPER_LOCK');
