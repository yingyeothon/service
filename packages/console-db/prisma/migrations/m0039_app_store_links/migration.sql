-- An app's store links and icon (docs/decisions.md *Catalog share links and
-- install bridge* #14, todo/92). Pure **expand**: eight nullable columns
-- appended in one ALTER, instant on MariaDB 10.5 and 11 (no rebuild, no lock,
-- cannot half-apply); every existing app gets NULL (no store link, no icon).
--
--   * `store_android_url`, `store_ios_url` the Google Play / App Store pages
--     `GET /s/{appId}` sends a phone to (host-checked by the console);
--   * `store_title`, `store_summary` the store link's own card text;
--   * `icon_key`, `icon_sha256`, `icon_width`, `icon_height` the square icon,
--     `apps/{appId}/icons/{sha256}.png`, shaped like m0037's image columns.
--
-- Not a `-- contract` file: `scripts/deploy.sh console <stage>` applies it
-- with no flag. An older console never selects the columns (the generated
-- client names its columns), so a rollback needs no schema step; the store
-- page then 404s, and an older app delete leaves the icon objects behind.
-- Console-only columns: no grant.
--
-- Verify (read-only, per stage):
--   SHOW CREATE TABLE catalog_apps

ALTER TABLE `catalog_apps`
    ADD COLUMN `store_android_url` VARCHAR(512) NULL,
    ADD COLUMN `store_ios_url` VARCHAR(512) NULL,
    ADD COLUMN `store_title` VARCHAR(255) NULL,
    ADD COLUMN `store_summary` VARCHAR(2000) NULL,
    ADD COLUMN `icon_key` VARCHAR(512) NULL,
    ADD COLUMN `icon_sha256` CHAR(64) NULL,
    ADD COLUMN `icon_width` INT NULL,
    ADD COLUMN `icon_height` INT NULL;
