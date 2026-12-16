-- Win-back Strike reminder counter (owner order 2026-12-16): how many
-- monthly win-back pushes a long-dormant user has received. Capped at
-- 3 in code, reset to 0 when the user claims again.
ALTER TABLE `users` ADD COLUMN `strike_winback_count` INT NOT NULL DEFAULT 0;
