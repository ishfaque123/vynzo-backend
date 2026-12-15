-- Contacts safe matching (2026-12-15): additive only.
ALTER TABLE `users` ADD COLUMN `contact_discoverable` BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE `users` ADD COLUMN `find_by_email` BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE `user_contacts` ADD COLUMN `match_type` VARCHAR(191) NOT NULL DEFAULT 'phone';
ALTER TABLE `user_contacts` ADD COLUMN `confidence` VARCHAR(191) NOT NULL DEFAULT 'confirmed';
ALTER TABLE `user_contacts` ADD COLUMN `expires_at` DATETIME(3) NULL;
CREATE INDEX `users_display_name_idx` ON `users`(`display_name`);
