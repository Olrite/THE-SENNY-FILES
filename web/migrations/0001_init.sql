CREATE TABLE IF NOT EXISTS vods (
  id TEXT PRIMARY KEY,
  stream_id TEXT,
  title TEXT NOT NULL,
  game TEXT,
  -- JSON array of {game, start_seconds, length_seconds}
  chapters TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  twitch_view_count INTEGER,
  width INTEGER,
  height INTEGER,
  size_bytes INTEGER,
  -- NULL until the archiver has uploaded the video; the site falls back to Twitch's player
  video_key TEXT,
  thumbnail_key TEXT,
  -- Twitch-hosted thumbnail, used until our own thumbnail exists
  thumbnail_url TEXT,
  chat_key TEXT,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vods_created ON vods (created_at DESC);

CREATE TABLE IF NOT EXISTS vod_chat_stats (
  vod_id TEXT PRIMARY KEY REFERENCES vods (id) ON DELETE CASCADE,
  message_count INTEGER NOT NULL,
  unique_chatters INTEGER NOT NULL,
  bits INTEGER NOT NULL DEFAULT 0,
  -- JSON array of message counts per minute of the VOD
  timeline TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS chatter_counts (
  vod_id TEXT NOT NULL REFERENCES vods (id) ON DELETE CASCADE,
  user_login TEXT NOT NULL,
  display_name TEXT NOT NULL,
  message_count INTEGER NOT NULL,
  PRIMARY KEY (vod_id, user_login)
);
CREATE INDEX IF NOT EXISTS idx_chatter_user ON chatter_counts (user_login);

CREATE TABLE IF NOT EXISTS emote_counts (
  vod_id TEXT NOT NULL REFERENCES vods (id) ON DELETE CASCADE,
  emote TEXT NOT NULL,
  emote_id TEXT,
  use_count INTEGER NOT NULL,
  PRIMARY KEY (vod_id, emote)
);

-- Live samples from the Twitch API, taken every few minutes while sennyk4 is live
CREATE TABLE IF NOT EXISTS stream_samples (
  stream_id TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  viewer_count INTEGER NOT NULL,
  game TEXT,
  title TEXT,
  started_at TEXT NOT NULL,
  PRIMARY KEY (stream_id, sampled_at)
);
CREATE INDEX IF NOT EXISTS idx_samples_time ON stream_samples (sampled_at);
