-- Marks archives whose chatter rows include link, mention, and emote counts.
ALTER TABLE vods ADD COLUMN chat_stats_version INTEGER NOT NULL DEFAULT 0;
