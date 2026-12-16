-- Daily Strike reminder marker (owner order 2026-12-16): PKT day of
-- the last reminder push, so each user gets at most one per day.
ALTER TABLE `users` ADD COLUMN `strike_reminder_day` VARCHAR(10) NULL;
