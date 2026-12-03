-- One-off production data fix for the two rows flagged by audit:live (issue #1).
-- Run AFTER PR #21 is deployed: the next rolling refresh re-searches each row by its
-- corrected name, and only #21's code resolves "Proair Hfa" to the metered dose inhaler.
--
-- Both rows are updated in place (same id, same rxcui): app watchlists, reminders and
-- transfer links store rxcuis on-device, so 855288 and 745752 must keep resolving.
-- Each UPDATE is pinned to the exact values seen on 2026-12-03, so it changes nothing
-- if the row has moved on since.

-- 1. Pre-checks. Expect: the two rows below, and 0 for both conflict counts.
SELECT id, rxcui, brand_name, generic_name, dosage_form FROM drugs WHERE id IN (362, 2724);
SELECT COUNT(*) AS unbranded_warfarin_conflicts
  FROM drugs WHERE id <> 362 AND brand_name IS NULL AND LOWER(generic_name) = 'warfarin';
SELECT COUNT(*) AS proair_hfa_conflicts
  FROM drugs WHERE id <> 2724 AND LOWER(brand_name) = 'proair hfa';

BEGIN;

-- 2. Row 362 (rxcui 855288): "Warfarin Sodium" is the generic name, not a brand. Make it the
--    unbranded warfarin row, as PR #21 resolves "Warfarin" and "warfarin sodium".
UPDATE drugs
   SET brand_name = NULL,
       generic_name = 'warfarin',
       updated_at = datetime('now')
 WHERE id = 362
   AND rxcui = '855288'
   AND brand_name = 'Warfarin Sodium'
   AND generic_name = 'warfarin sodium';
SELECT changes() AS warfarin_rows_updated;   -- expect 1

-- 3. Row 2724 (rxcui 745752): this rxcui is the ProAir HFA metered dose inhaler, but the row
--    carries the Digihaler's name and dry-powder form (duplicating row 322, rxcui 2166797).
UPDATE drugs
   SET brand_name = 'Proair Hfa',
       dosage_form = 'metered dose inhaler',
       updated_at = datetime('now')
 WHERE id = 2724
   AND rxcui = '745752'
   AND brand_name = 'Proair Digihaler'
   AND dosage_form = 'dry powder inhaler';
SELECT changes() AS proair_rows_updated;     -- expect 1

-- 4. Post-checks. Expect: row 362 unbranded "warfarin"; row 2724 "Proair Hfa" metered dose
--    inhaler; row 322 untouched; no duplicate brand names left.
SELECT id, rxcui, brand_name, generic_name, dosage_form FROM drugs WHERE id IN (322, 362, 2724);
SELECT LOWER(brand_name) AS brand, COUNT(*) AS n
  FROM drugs WHERE brand_name IS NOT NULL GROUP BY LOWER(brand_name) HAVING COUNT(*) > 1;

-- If every expectation above held:
COMMIT;
-- Otherwise run ROLLBACK; instead of COMMIT.
