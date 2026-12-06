$root = Join-Path $PSScriptRoot ".."
$ErrorActionPreference = "Stop"

New-Item -ItemType Directory -Force ".\src\services", ".\src\utils" | Out-Null

# Syncs
Copy-Item "$root\src\internal_db_sync.js"           ".\src\internal_db_sync.js"           -Force
Copy-Item "$root\src\sp_only_sync.js"                ".\src\sp_only_sync.js"                -Force
Copy-Item "$root\src\services\azureSqlService.js"    ".\src\services\azureSqlService.js"    -Force
Copy-Item "$root\src\utils\connectWithRetry.js"      ".\src\utils\connectWithRetry.js"      -Force
Copy-Item "$root\blobLogger.js"                      ".\blobLogger.js"                      -Force

# Scheduler (automated scraping) and everything it requires.
# Destination is the PARENT folder (.\src): copying a folder onto an existing
# folder of the same name would create a nested scheduler\scheduler.
Copy-Item "$root\src\urls.js"     ".\src\urls.js" -Force
Copy-Item "$root\src\scheduler"   ".\src" -Recurse -Force
Copy-Item "$root\src\scraper"     ".\src" -Recurse -Force
Copy-Item "$root\src\parsers"     ".\src" -Recurse -Force
Copy-Item "$root\src\monitoring"  ".\src" -Recurse -Force
Copy-Item "$root\src\services\competitorPriceService.js" ".\src\services\" -Force
Copy-Item "$root\src\services\scrapeStatsService.js"     ".\src\services\" -Force
Copy-Item "$root\src\services\Insightsservice.js"        ".\src\services\" -Force

# Guard against the nested-folder mistake (it bloats the upload).
foreach ($d in "scheduler", "scraper", "parsers", "monitoring") {
  if (Test-Path ".\src\$d\$d") { throw "Nested folder .\src\$d\$d found - delete it before deploying" }
}

Write-Host "Synced syncs, scheduler, scraper, parsers, monitoring, urls.js and their services into azure-functions/src"
