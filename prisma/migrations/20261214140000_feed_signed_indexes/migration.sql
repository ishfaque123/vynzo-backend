-- Signed-in feed speed (2026-12-14): additive indexes only.
CREATE INDEX `posts_visibility_created_idx` ON `posts`(`visibility`, `created_at`);
CREATE INDEX `likes_user_created_idx` ON `likes`(`user_id`, `created_at`);
CREATE INDEX `comments_user_created_idx` ON `comments`(`user_id`, `created_at`);
CREATE INDEX `post_views_viewer_created_idx` ON `post_views`(`viewer_id`, `created_at`);
