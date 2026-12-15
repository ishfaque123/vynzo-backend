-- Comment dislike (MySQL): additive enum value on comment reaction tables
-- only. The post `likes` table is untouched, so a post 'dislike' is
-- impossible at the DB level too (post API validation also rejects it).
ALTER TABLE `comment_reactions` MODIFY `type` ENUM('like', 'dislike', 'love', 'haha', 'wow', 'sad', 'angry') NOT NULL DEFAULT 'like';
ALTER TABLE `reel_comment_reactions` MODIFY `type` ENUM('like', 'dislike', 'love', 'haha', 'wow', 'sad', 'angry') NOT NULL DEFAULT 'like';
