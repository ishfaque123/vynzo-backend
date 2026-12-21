-- Official @frienzo post notification (owner order 2026-12-21):
-- inactive users get one "Frianzo posted something new" phone
-- notification when only the official @frienzo account posts.
-- Additive only: one new ENUM value appended, nothing removed.
ALTER TABLE `notifications` MODIFY COLUMN `type` ENUM('follow','post_like','post_comment','comment_like','comment_reply','post_share','new_device_login','account_restricted','account_banned','reel_like','reel_comment','reel_reply','comment_mention','verification_approved','verification_rejected','comment_removed','post_removed','reel_removed','messaging_restricted','viral_post','boost_approved','account_activated','follower_milestone','friend_request','friend_request_accepted','official_post');
