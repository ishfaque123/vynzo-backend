-- Welcome Back 100 Coins (owner order 2026-12-16): one-time gift for
-- users inactive 7+ days. Eligibility is stamped while dormant (or
-- on the returning request, before last_login_date refreshes), the
-- claim flips claimed_at atomically with the Coins payment, and the
-- UNIQUE device session id limits the gift to one account per device.
ALTER TABLE `users` ADD COLUMN `welcome_back_eligible_at` DATETIME(3) NULL;
ALTER TABLE `users` ADD COLUMN `welcome_back_claimed_at` DATETIME(3) NULL;
ALTER TABLE `users` ADD COLUMN `welcome_back_device_session_id` VARCHAR(191) NULL;
CREATE UNIQUE INDEX `users_welcome_back_device_session_id_key` ON `users`(`welcome_back_device_session_id`);
