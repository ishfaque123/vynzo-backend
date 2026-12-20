-- Relationship status (owner order 2026-12-20): optional Intro field,
-- 'Single' or 'Married' only (validated in the API layer), NULL when
-- the user has not set it. Additive only, no backfill.
ALTER TABLE `users` ADD COLUMN `relationship_status` VARCHAR(32) NULL;
