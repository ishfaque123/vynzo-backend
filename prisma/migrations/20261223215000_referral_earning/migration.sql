-- Referral earning (owner order 2026-12-23).
-- Additive columns only; existing referrals keep status 'none'.
ALTER TABLE `referrals`
  ADD COLUMN `earning_status` VARCHAR(20) NOT NULL DEFAULT 'none',
  ADD COLUMN `earning_amount` DOUBLE NOT NULL DEFAULT 0,
  ADD COLUMN `earning_reason` VARCHAR(60) NULL,
  ADD COLUMN `referrer_country` VARCHAR(60) NULL,
  ADD COLUMN `referred_country` VARCHAR(60) NULL,
  ADD COLUMN `ip_country` VARCHAR(2) NULL,
  ADD COLUMN `active_days` INT NOT NULL DEFAULT 0,
  ADD COLUMN `last_active_day` VARCHAR(10) NULL,
  ADD COLUMN `earning_confirmed_at` DATETIME(3) NULL;
