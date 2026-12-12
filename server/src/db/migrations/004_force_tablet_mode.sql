-- Forced Windows tablet mode (docs/TABLET_HANDHELD.md, agent 1.2).
-- Additive with defaults: nobody is opted in, old sessions record nothing.

-- Account preference: ask the gaming PC to force tablet mode for my sessions.
ALTER TABLE users ADD COLUMN force_tablet_mode INTEGER NOT NULL DEFAULT 0
  CHECK (force_tablet_mode IN (0, 1));

-- What the session asked the host for (NULL = host changes not enabled).
ALTER TABLE sessions ADD COLUMN tablet_mode INTEGER
  CHECK (tablet_mode IS NULL OR tablet_mode IN (0, 1));
