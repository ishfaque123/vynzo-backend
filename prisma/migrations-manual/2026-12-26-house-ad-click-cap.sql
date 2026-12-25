-- House ad click cap (owner order 2026-12-26): the ad also stops
-- after 50 counted clicks, or 1000 counted views, whichever first.
-- Additive only. Run once on EC2 MySQL BEFORE restarting the backend
-- with the new code (the new feed query selects the click columns).
-- Never prisma db push. Safe to re-run: column adds are guarded.

SET @has_click_cap = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'house_ads' AND COLUMN_NAME = 'click_cap'
);
SET @sql = IF(@has_click_cap = 0,
  'ALTER TABLE house_ads ADD COLUMN click_cap INT NOT NULL DEFAULT 50',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @has_click_count = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'house_ads' AND COLUMN_NAME = 'click_count'
);
SET @sql = IF(@has_click_count = 0,
  'ALTER TABLE house_ads ADD COLUMN click_count INT NOT NULL DEFAULT 0',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS house_ad_clicks (
  id VARCHAR(191) NOT NULL,
  ad_id VARCHAR(191) NOT NULL,
  viewer_key VARCHAR(80) NOT NULL,
  hour_bucket INT NOT NULL,
  clicked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE INDEX house_ad_clicks_ad_id_viewer_key_hour_bucket_key (ad_id, viewer_key, hour_bucket),
  INDEX house_ad_clicks_ad_id_clicked_at_idx (ad_id, clicked_at),
  CONSTRAINT house_ad_clicks_ad_id_fkey FOREIGN KEY (ad_id) REFERENCES house_ads (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- First campaign gets the 50 click cap. Counts are not reset.
UPDATE house_ads
SET click_cap = 50
WHERE id = 'avengers-doomsday-trailer-2026';
