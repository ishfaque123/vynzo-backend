-- UserContact (owner order 2026-12-02, contacts-first feed): the
-- viewer's own phone contacts who are on Frianzo, persisted so the
-- feed can rank their posts/reels first. Populated by matchContacts
-- as an atomic replace on every contacts upload.
--
-- STAGING ONLY — apply only through the normal reviewed migration
-- process, never by pushing the schema directly. Do NOT run against
-- any live database from this workspace.
--
-- Safe to run on the live DB: the new table starts empty, so no
-- existing row is touched. The unique (owner_id, contact_user_id)
-- pair means one row per contact per owner, never duplicated. Both
-- foreign keys CASCADE on user delete, so no orphan rows can survive
-- an account deletion. The unique index's left column (owner_id)
-- serves the feed's per-owner lookup; the extra contact_user_id
-- index serves reverse lookups (who saved a given user as a contact).

-- CreateTable
CREATE TABLE `user_contacts` (
    `id` VARCHAR(191) NOT NULL,
    `owner_id` VARCHAR(191) NOT NULL,
    `contact_user_id` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`id`),
    UNIQUE KEY `user_contacts_owner_id_contact_user_id_key` (`owner_id`, `contact_user_id`),
    INDEX `user_contacts_contact_user_id_idx` (`contact_user_id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `user_contacts` ADD CONSTRAINT `user_contacts_owner_id_fkey` FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `user_contacts` ADD CONSTRAINT `user_contacts_contact_user_id_fkey` FOREIGN KEY (`contact_user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
