-- Per-chatter link, @sennyk4, and emote counts for the stats leaderboards.
ALTER TABLE chatter_counts ADD COLUMN link_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chatter_counts ADD COLUMN mention_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chatter_counts ADD COLUMN emote_count INTEGER NOT NULL DEFAULT 0;
