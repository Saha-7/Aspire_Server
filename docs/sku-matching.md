# How Aspire matches SKUs and Shopify variants

*Written Dec 2026, after the SKU fix. Plain-language version; the code references at the end are for the technical doc.*

---

## 1. The problem in one minute

Some Shopify SKUs contain characters that **look normal but are not normal**:

| What you see | What is really there | Count (scan) |
|---|---|---|
| `KP.1800H.001` | **K** and **P** are *Greek* letters (Κ U+039A, Ρ U+03A1) | 7 |
| `48GQ900-B` | the `-` is a *non-breaking hyphen* (U+2011) | 25 |
| `ABC 123` | the space is a *non-breaking space* (U+00A0) | 14 |
| `XYZ-100` | an *invisible direction mark* (U+200E) hides at the start or end | 93 |
| `GeForce-RTX™-…` | a real `™` sign | 12 |

The **old code deleted every non-English character**. That was fine for invisible marks, but it broke the others:

- `ΚΡ.1800H.001` became **`.1800H.001`** (the first two letters disappeared)
- `48GQ900‑B` became **`48GQ900B`** (the hyphen disappeared)
- `BATTLE-AX B650M…` lost its spaces

Because of that, Aspire's SKU no longer matched Shopify, Zoho or competitor sites. The results: **blank competitor price, wrong or missing purchase price, and failed Push to Shopify.**

**The fix in one sentence:** *convert* look-alike characters to their normal form instead of deleting them, do it the same way everywhere, and remember the original Shopify text when talking back to Shopify.

---

## 2. Where SKUs come from

```mermaid
flowchart LR
  S["Shopify<br/>vw_Shopify_Product_SKUs<br/>(one row per listing / variant)"] --> C
  Z["Zoho purchase bills<br/>vw_Zoho_Bills_Data"] --> C
  C["Cleaning<br/>normalizeSKU()"] --> M["Match Shopify ↔ Zoho<br/>(purchase price)"]
  M --> D["One row per SKU<br/>(duplicate rule)"]
  D --> IP[("InternalProducts")]
  CP["Competitor sites<br/>(scraper)"] --> CPT[("CompetitorPrices")]
  IP <-->|"same SKU text<br/>(upper/lower case ignored)"| CPT
  U["CSV uploads / UI"] -->|"cleaned the same way"| IP
  IP -->|"Push price / stock<br/>uses the ORIGINAL Shopify SKU"| SH["Shopify"]
```

---

## 3. Step 1: Cleaning a SKU (`normalizeSKU`)

Every SKU is cleaned **once**, as soon as it is read: from Shopify, from Zoho, from a CSV upload and from the UI. The **same rules** run in the backend and in the browser (a test checks that both copies give identical results).

| Rule | Example (before → after) |
|---|---|
| Invisible characters are **removed** (direction marks, zero-width space, BOM, …) | `[hidden mark]XYZ-100` → `XYZ-100` |
| Special spaces → **normal space** | `ABC 123` (no-break) → `ABC 123` |
| Special hyphens → **normal `-`** | `48GQ900‑B` → `48GQ900-B` |
| Greek / Cyrillic letters that look Latin → **Latin** | `ΚΡ.1800H.001` → `KP.1800H.001` |
| Spaces at the start and end are **trimmed** | `" DS1522+ "` → `DS1522+` |
| **Everything else is kept**, e.g. `™`, `+`, `.`, `/` | `GeForce-RTX™-5060` stays as is |

Important properties:
- **Cleaning twice changes nothing.** That's why it is safe to clean again anywhere.
- Only the **cleaned** SKU is stored in `InternalProducts.SKU_ID`.
- If a SKU still contains an unusual character after cleaning, it is **kept** and **listed in the sync log** ("SKUs still contain unusual characters"), so nothing odd goes unnoticed.

---

## 4. Step 2: Matching Shopify with Zoho (purchase price, PP)

### 4a. The match key
To compare a Shopify SKU with a Zoho SKU, both are turned into a **match key**:

1. clean it (step 1)
2. make it lower-case
3. ignore `™ ® ©` (Zoho SKUs are often typed without them)
4. remove a trailing **`-OLD`** (Zoho's marker for a retired item)

So `ΚΡ.1800H.001` (Shopify), `KP.1800H.001` (Zoho), `kp.1800h.001` and `KP.1800H.001-OLD` all have the match key **`kp.1800h.001`**.

### 4b. Which bill wins

```mermaid
flowchart TD
  A["Shopify SKU"] --> B{"Any Zoho bill with the same<br/>match key?"}
  B -- no --> N1["PP = empty<br/>(no bill)"]
  B -- yes --> W{"Any of those bills inside the<br/>category's PP window?<br/>(CategorySettings.PPLookbackDays, default 30 days)"}
  W -- no --> N2["PP = empty<br/>LastBillDate = date of the newest bill (for info)"]
  W -- yes --> R{"Is there a Zoho SKU written EXACTLY<br/>like the Shopify SKU?"}
  R -- yes --> P1["Use the newest bill of that exact Zoho SKU"]
  R -- no --> O{"Any normal (not -OLD) Zoho SKU<br/>with a bill in the window?"}
  O -- yes --> P2["Use the newest of those bills"]
  O -- no --> P3["Use the newest '-OLD' bill<br/>(fallback)"]
```

In words:
1. **Only valid bills count:** status `paid`, `partially_paid`, `open`, `overdue` or `approved`. **Not** `pending_approval`, `draft`, `rejected` or cancelled.
2. **Only recent bills count:** the window is set **per category** (`CategorySettings.PPLookbackDays`; 30 days when a category has no value).
3. **Exact text first** (the senior's rule): if Zoho has two SKUs that look the same after cleaning (e.g. a Greek and a Latin copy), the one typed exactly like the Shopify SKU wins.
4. Otherwise, the **newest** bill of the normal Zoho item wins.
5. A bill on a retired **`X-OLD`** item is used **only if `X` has no bill in the window**.

### 4c. Manual PP vs bill PP: **known open issue**
The intended rule is "whichever is newer wins: manual PP or bill PP". **Today the sync still overwrites PP with the bill PP (or empty) on every run**, so a manual PP only lasts until the next sync. This was already the case before the SKU fix and is tracked as a separate change.

---

## 5. Step 3: Duplicate listings → one row per SKU (the "variant" rule)

In Shopify, **every variant has its own SKU**. But after cleaning, two different listings can end up with the **same** SKU, for example:
- a Greek copy `ΚΡ.1800H.001` and a Latin copy `KP.1800H.001`
- `CRU12V3A` and `CRU12V3A` + an invisible no-break space at the end
- the same SKU on two products (old/draft duplicates)

`InternalProducts` can hold only **one row per SKU**, so one listing is chosen with a **fixed rule**:

```mermaid
flowchart TD
  L["Several Shopify listings → same cleaned SKU<br/>(upper/lower case ignored)"] --> R1{"1. Is the listing's original SKU already clean?<br/>(e.g. the Latin copy)"}
  R1 --> R2{"2. Enabled in Shopify?"}
  R2 --> R3{"3. In stock?"}
  R3 --> R4{"4. Original SKU text (alphabetical)<br/>→ result never depends on row order"}
  R4 --> R5{"5. Lowest selling price"}
  R5 --> K["Winner: its SP / isActive / isInStock<br/>are stored. Every case is logged."]
```

- The rule is checked in order; the first rule that tells the listings apart decides.
- **The same rule is used by the 30-minute sync, the 10-minute SP-only sync, Push to Shopify and the stock upload.** Before the fix, the two syncs picked differently ("last one wins" vs "first one wins"), so about 12 rows flipped their price on every run.
- `™` listings are **not** merged: `GeForce-RTX-5060-…` and `GeForce-RTX™-5060-…` are two different Shopify listings, so they are **two rows** (agreed with Krishna). Both get the same purchase price, because `™` is ignored when matching Zoho.

---

## 6. Step 4: Talking back to Shopify (Push price and stock)

Aspire stores the cleaned SKU (`KP.1800H.001`), but Shopify only knows the **original** text (`ΚΡ.1800H.001`). So **Push never sends the cleaned SKU blindly**:

```mermaid
flowchart TD
  P["Push price for KP.1800H.001"] --> V["Look up every Shopify listing whose<br/>cleaned SKU = KP.1800H.001<br/>(Shopify views, cached 5 min)"]
  V --> W["Pick the listing the app is showing<br/>(same duplicate rule as section 5)"]
  W --> S1{"Search Shopify with that listing's<br/>ORIGINAL SKU (quoted), exact match"}
  S1 -- "1 found" --> OK["Update that variant's price"]
  S1 -- "0 found" --> S2{"Search with the cleaned SKU"}
  S2 -- "1 found" --> OK
  S2 -- "0 found" --> S3{"Search with the other listings'<br/>original SKUs"}
  S3 -- "1 found" --> OK
  S3 -- "0 found" --> S4{"Find the variant through the listing's<br/>inventory item id"}
  S4 -- "1 found" --> OK
  S4 -- "0 found" --> E1["Error: No Shopify variant found"]
  S1 -- "2+ found" --> E2["Error: Ambiguous SKU, refusing to guess"]
```

- **Exact match only.** If Shopify returns two variants with exactly that SKU, nothing is changed.
- The SKU is put **in quotes** in the search, so spaces, `+`, `:` etc. no longer break it.
- **Stock upload** uses the same idea: Shopify's inventory view is read with the same cleaning, and when several listings share a cleaned SKU, stock goes to the listing the app shows.

---

## 7. Step 5: Competitor prices
Competitor prices are matched on **the same SKU text, ignoring upper/lower case and spaces at the ends** (`InternalProducts.SKU_ID` ↔ `CompetitorPrices.SKU`). The category is not used. With the fix, `KP.1800H.001`, `DCP-T230`, `48GQ900-B` etc. are stored the way competitor sites write them, so they can match again.

**Limitation:** SKUs scraped from competitor sites are only trimmed, not cleaned with `normalizeSKU`. A competitor page that uses a look-alike character would still not match. That's possible follow-up work.

---

## 8. Step 6: The one-time clean-up of old broken rows
The old code had saved rows under broken SKUs (`.1800H.001`, `48GQ900B`, …). For every Shopify SKU we can compute both its **old** key (old cleaning) and its **new** key (new cleaning), so the old→new pairs are **known exactly, not guessed**.

- Switched with the Function App setting `SKU_MIGRATION_MODE`: `dry` (default, only logs), `apply` (does it), `off`.
- A pair is processed only when the **new row already exists**. The old row is never deleted while it's the only copy.
- If the old row had a **manual PP** (and an actual PP value) that is newer than the new row's last bill, it is copied to the new row.
- The old row's **InsightAlerts** are deleted with it. History tables (audit, stock log) are **not touched**.
- Everything happens in **one transaction**: any error rolls everything back. It refuses to run if more than 300 pairs show up (a sign something is wrong).
- An old key that is still a real, current SKU is **never** touched.

**Result (2 Dec 2026):** 33 old rows removed; 0 alerts affected; 1 manual PP carried over (`KP.1800H.001.`). Backup: `InternalProducts_bak_20261202`, `InsightAlerts_bak_20261202`.

---

## 9. Worked examples

| Shopify (original) | Stored as | Zoho bill used | Push finds |
|---|---|---|---|
| `ΚΡ.1800H.001` (Greek) **and** `KP.1800H.001` (Latin) | **one** row `KP.1800H.001`, data from the Latin listing | any `KP.1800H.001` bill (match key) | the Latin variant (`original-sku`) |
| `HMAA1GS6CJR6N‑XN` (non-breaking hyphen) | `HMAA1GS6CJR6N-XN` | normal match | the variant with the special hyphen (`original-sku`) |
| `CRU12V3A` **and** `CRU12V3A` + no-break space | one row `CRU12V3A` | normal match | the no-break-space variant (`other-listing`): the clean one doesn't exist in Shopify |
| `TD1630-3`, Zoho has only `TD1630-3-OLD` bills recently | `TD1630-3` | the `-OLD` bill (fallback) | n/a |
| `GeForce-RTX™-5060-8G-SHADOW-2X-OC` and the same without `™` | **two** rows | the same bill for both (`™` ignored) | each its own variant |

---

## 10. Numbers from the real data (preview run, 2 Dec 2026)

| | |
|---|---|
| Shopify listings read | 11,268 |
| Unique SKUs after the duplicate rule | 11,088 |
| SKUs with several listings | 177 |
| SKUs that changed when cleaned | 139 |
| Zoho bill lines (last 30 days) / unique SKUs | 1,121 / 685 |
| SKUs with a PP | 648 (2 decided by exact text, 5 by `-OLD` fallback) |
| Existing rows changed by the new code (excluding new/old rows) | 16 before deploy, all explained; 1 after (a Shopify price change) |
| Old broken rows removed | 33 |
| Automated tests | 44, all passing (no database or Shopify needed) |

---

## 11. Questions you will probably get

**Why not just delete the strange characters, like before?**
Deleting is right for invisible characters but wrong for visible ones. Deleting `ΚΡ` turned `KP.1800H.001` into `.1800H.001`, which matches nothing.

**Why convert Greek letters to Latin instead of keeping them?**
Bills in Zoho, competitor sites and people typing SKUs all use Latin letters. One standard form lets every source match.

**Doesn't that make Push fail, since Shopify has the Greek version?**
No. Push looks up the original Shopify text first (section 6).

**What if Zoho has both a Greek and a Latin version of the same SKU?**
The one typed exactly like the Shopify SKU wins; otherwise the newest bill.

**What if two Shopify listings become the same SKU?**
The fixed rule in section 5 picks one, the same way everywhere, and every case is logged.

**Is matching case-sensitive?**
No. The database ignores case (`SQL_Latin1_General_CP1_CI_AS`), so the code ignores it too.

**What happens with a new strange character we haven't seen?**
If it's not in the cleaning table, it's kept as is and reported in the sync log under "unusual characters". Adding it is a one-line change, done in both copies.

**Can the clean-up delete a real product?**
Only rows whose key is produced *solely* by the old broken cleaning, never a key that is a current SKU. It needs the new row to exist first, and it runs in one transaction with a backup taken first.

**Does the manual purchase price win over the bill?**
That's the intended rule, but today the sync still overwrites it (section 4c). It's a separate fix.

**How was it tested?**
Automated tests for every rule above (cleaning, matching, `-OLD`, duplicates, clean-up incl. rollback, Push lookup, stock, frontend copy), a read-only preview against the real data before and after deploy, a read-only Push lookup against Shopify, and SQL checks before/after (`sql/sku_checks.sql`).

---

## 12. Code references (for the technical doc)

| What | Where |
|---|---|
| Cleaning, match key, `-OLD`, bill choice, duplicate rule | `src/services/azureSqlService.js`: `normalizeSKU`, `skuMatchKey`, `baseMatchKey`, `pickZohoBill`, `resolveSkuCollisions` |
| 30-minute sync + old-row clean-up | `src/internal_db_sync.js`: `syncInternalProducts`, `retireLegacySkuRows` |
| 10-minute SP-only sync | `src/sp_only_sync.js` |
| Push variant lookup | `src/services/shopifyService.js`: `getShopifyVariantBySku` |
| Shopify listings for a SKU | `src/services/azureSqlService.js`: `getShopifyListingsForSku` |
| Stock upload | `src/services/inventoryService.js` |
| API: cleaning incoming SKUs | `src/api_server.js` (middleware after `express.json`) |
| Browser copy of the cleaning | `Frontend/src/utils/sku.js` |
| Competitor matching | `src/recommendation_engine.js`: `buildCompetitorMap` |
| Tests | `tests/sku.test.js` |
| Read-only checks | `scripts/sku_preview.js`, `scripts/push_lookup_check.js`, `sql/sku_checks.sql` |
