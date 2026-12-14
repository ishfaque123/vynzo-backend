-- Weekly Challenge tasks (owner order 2026-12-14): follow 50 = 20
-- Coins, like 500 = 25, comment 25 = 25, watch 10 reels = 10,
-- get 10 new followers = 30. Progress resets every Monday
-- (Asia/Karachi); each task is claimable once per week on any day.
-- Safe on the live DB: one new empty table, no existing row touched.
-- Apply only through the normal reviewed migration process
-- (prisma migrate deploy); never push the schema directly.

-- CreateTable
CREATE TABLE `weekly_task_claims` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `week_start` VARCHAR(10) NOT NULL,
    `task_key` VARCHAR(32) NOT NULL,
    `coins` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`id`),
    UNIQUE INDEX `weekly_task_claims_user_id_week_start_task_key_key` (`user_id`, `week_start`, `task_key`),
    INDEX `weekly_task_claims_user_id_week_start_idx` (`user_id`, `week_start`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `weekly_task_claims` ADD CONSTRAINT `weekly_task_claims_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
