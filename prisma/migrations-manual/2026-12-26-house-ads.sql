-- House ad system (owner order 2026-12-26). Additive only: two new
-- tables, no existing table is touched. Run once on EC2 MySQL.
-- Never prisma db push.

CREATE TABLE IF NOT EXISTS house_ads (
  id VARCHAR(191) NOT NULL,
  title VARCHAR(200) NOT NULL,
  body VARCHAR(500) NULL,
  image_url VARCHAR(500) NOT NULL,
  link_url VARCHAR(500) NOT NULL,
  button_text VARCHAR(40) NOT NULL DEFAULT 'Learn More',
  sponsor_name VARCHAR(100) NOT NULL,
  target_country VARCHAR(2) NOT NULL,
  view_cap INT NOT NULL,
  view_count INT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX house_ads_is_active_created_at_idx (is_active, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS house_ad_views (
  id VARCHAR(191) NOT NULL,
  ad_id VARCHAR(191) NOT NULL,
  viewer_key VARCHAR(80) NOT NULL,
  hour_bucket INT NOT NULL,
  viewed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE INDEX house_ad_views_ad_id_viewer_key_hour_bucket_key (ad_id, viewer_key, hour_bucket),
  INDEX house_ad_views_ad_id_viewed_at_idx (ad_id, viewed_at),
  CONSTRAINT house_ad_views_ad_id_fkey FOREIGN KEY (ad_id) REFERENCES house_ads (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- First campaign: Avengers Doomsday trailer, Pakistan only,
-- stops after 1000 counted views.
INSERT INTO house_ads
  (id, title, body, image_url, link_url, button_text, sponsor_name, target_country, view_cap, view_count, is_active)
VALUES
  ('avengers-doomsday-trailer-2026',
   'Avengers Doomsday Trailer',
   'The official trailer is out. Watch it now and tell us in the comments how the film looks.',
   'https://www.frianzo.online/ads/avengers-doomsday-trailer.svg',
   'https://www.youtube.com/results?search_query=Avengers+Doomsday+official+trailer',
   'Watch Trailer',
   'Marvel Studios',
   'PK',
   1000,
   0,
   1)
ON DUPLICATE KEY UPDATE id = id;
