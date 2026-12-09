-- Tablet & handheld mode (docs/TABLET_HANDHELD.md).
-- All columns are additive with defaults, so existing rows keep today's
-- behaviour: users follow device detection, sessions record no profile and
-- every PC is a Windows host.

-- Account-wide UI preference; a device-local override in the browser wins.
ALTER TABLE users ADD COLUMN ui_profile TEXT NOT NULL DEFAULT 'auto'
  CHECK (ui_profile IN ('auto', 'standard', 'tablet'));

-- Profile of the client that started the session (NULL = not reported).
ALTER TABLE sessions ADD COLUMN input_profile TEXT
  CHECK (input_profile IS NULL OR input_profile IN ('standard', 'tablet'));

-- Host operating system; selects the platform layer (server/src/platform).
ALTER TABLE pcs ADD COLUMN host_os TEXT NOT NULL DEFAULT 'windows'
  CHECK (host_os IN ('windows', 'linux'));
