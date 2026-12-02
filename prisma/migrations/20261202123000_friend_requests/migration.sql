-- Friend requests (owner order 2026-12-02, Facebook-style): a real
-- request/accept system for private accounts. Tapping "Add Friend" on
-- a private account sends a row here (button shows "Requested"); the
-- receiver accepts or declines it on the Friend Requests page, and only
-- on accept do the two follows get created (mutual friends).
--
-- STAGING ONLY — apply only through the normal reviewed migration
-- process, never by pushing the schema directly. Do NOT run against
-- any live database from this workspace.
--
-- Safe to run on the live DB: the new table starts empty, so no
-- existing row is touched. The unique (sender_id, receiver_id) pair
-- means only one live request can exist between two people; a
-- declined/cancelled request is re-opened (status back to pending) on
-- a re-send, never duplicated. Both foreign keys CASCADE on user
-- delete, so no orphan rows can survive an account deletion.
--
-- The notifications.type enum change below MUST list every value the
-- live DB already has (the list is the live-DB enum, including
-- 'account_activated', which the Prisma enum now also records — see
-- B1 of the 2026-12-02 Gemini review) plus the two new friend-request
-- types. The enum is changed ONLY by this migration; the old runtime
-- ALTER in notificationService.ts was removed (B2), so this file is
-- the single source of truth. Dropping a value that existing rows use
-- would make the ALTER fail, so the list below is the full live list
-- + 'friend_request' + 'friend_request_accepted', nothing removed.

-- CreateTable
CREATE TABLE `friend_requests` (
  `id` VARCHAR(191) NOT NULL,
  `sender_id` VARCHAR(191) NOT NULL,
  `receiver_id` VARCHAR(191) NOT NULL,
  `status` ENUM('pending', 'accepted', 'declined', 'cancelled') NOT NULL DEFAULT 'pending',
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `responded_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `friend_requests_sender_id_receiver_id_key` (`sender_id`, `receiver_id`),
  INDEX `friend_requests_receiver_id_status_idx` (`receiver_id`, `status`),
  INDEX `friend_requests_sender_id_status_idx` (`sender_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `friend_requests` ADD CONSTRAINT `friend_requests_sender_id_fkey` FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `friend_requests` ADD CONSTRAINT `friend_requests_receiver_id_fkey` FOREIGN KEY (`receiver_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Extend the notifications.type enum with the two friend-request types
-- (append only — every existing value is kept).
ALTER TABLE `notifications` MODIFY COLUMN `type` ENUM('follow','post_like','post_comment','comment_like','comment_reply','post_share','new_device_login','account_restricted','account_banned','reel_like','reel_comment','reel_reply','comment_mention','verification_approved','verification_rejected','comment_removed','post_removed','reel_removed','messaging_restricted','viral_post','boost_approved','account_activated','follower_milestone','friend_request','friend_request_accepted');
