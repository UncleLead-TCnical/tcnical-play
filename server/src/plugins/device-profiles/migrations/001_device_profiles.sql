-- Devices Profile module (plugin id: device-profiles)
-- Owns every table prefixed device_profiles_.

-- The screens a user streams to. Advisory only: the stream itself is set in
-- Moonlight on that device. Bounds match LIMITS in ../index.js.
CREATE TABLE device_profiles_items (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         TEXT    NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 40),
  width        INTEGER NOT NULL CHECK (width BETWEEN 240 AND 15360),
  height       INTEGER NOT NULL CHECK (height BETWEEN 240 AND 15360),
  refresh_hz   REAL    NOT NULL CHECK (refresh_hz BETWEEN 24 AND 540),   -- fractional rates such as 59.94
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (user_id, name)
) STRICT;
