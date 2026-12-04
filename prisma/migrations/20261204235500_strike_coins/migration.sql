-- Strike (7-day daily streak) + Coins (owner order 2026-12-04):
-- every day the user taps Claim on the Strike page (/strike) and earns
-- Coins (Day 1 = 20 ... Day 7 = 140, +20/day); Coins are spent to Boost
-- their own post (100 Coins = 1-day Boost, placeholder — owner to
-- decide). Miss one day and the streak restarts from Day 1 (owner
-- decision Dec 4 23:50).
--
-- STAGING ONLY — apply only through the normal reviewed migration
-- process, never by pushing the schema directly. Do NOT run against
-- any live database from this workspace.
--
-- Safe to run on the live DB: the five new `users` columns start at
-- 0/NULL for every existing user (no row is touched, no data is
-- lost); `coin_transactions` starts empty; making
-- `post_boosts.screenshot_url` nullable touches no existing row
-- (every paid boost already has a screenshot — only Coins Boosts,
-- which have no payment screenshot, store NULL). The unique index on
-- `coin_transactions` is not needed (one row per movement, no
-- dedupe key); the (user_id, created_at) index serves the per-user
-- history read.

-- AlterTable
ALTER TABLE `users` ADD COLUMN `coin_balance` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `strike_streak` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `strike_last_claim_day` VARCHAR(10) NULL,
    ADD COLUMN `strike_best_streak` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `strike_total_claims` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `post_boosts` MODIFY COLUMN `screenshot_url` VARCHAR(191) NULL;

-- AlterTable (Strike update, owner Dec 5 00:11, "200 Coins 1 Hour"):
-- a Coins Boost runs for 1 HOUR (plan_hours = 1, plan_days = 0).
-- There is NO day option for a Coins Boost. NULL for paid Boosts.
ALTER TABLE `post_boosts` ADD COLUMN `plan_hours` INTEGER NULL;

-- CreateTable
CREATE TABLE `coin_transactions` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `amount` INTEGER NOT NULL,
    `type` VARCHAR(20) NOT NULL,
    `ref_id` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`id`),
    INDEX `coin_transactions_user_id_created_at_idx` (`user_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `coin_transactions` ADD CONSTRAINT `coin_transactions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
