-- Set when an archived VOD has been re-encoded down to the long-term resolution.
ALTER TABLE vods ADD COLUMN downscaled_at TEXT;
