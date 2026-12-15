-- HDR/SDR colour profile per device (docs/HDR_COLOR_PROFILES.md).
-- Bounds match COLOR_LIMITS in server/src/lib/colorProfile.js.
-- color_mode: auto = HDR when the device and the PC both can; hdr/sdr = the player's choice.
ALTER TABLE device_profiles_items ADD COLUMN color_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (color_mode IN ('auto', 'hdr', 'sdr'));
-- Brightest the device's screen gets (nits), for in-game HDR calibration. NULL = not set.
ALTER TABLE device_profiles_items ADD COLUMN hdr_peak_nits INTEGER
  CHECK (hdr_peak_nits IS NULL OR hdr_peak_nits BETWEEN 100 AND 10000);
-- Windows "SDR content brightness" while in HDR (nits, 80 = Windows minimum). NULL = leave as is.
ALTER TABLE device_profiles_items ADD COLUMN sdr_white_nits INTEGER
  CHECK (sdr_white_nits IS NULL OR sdr_white_nits BETWEEN 80 AND 480);
-- What the browser on that device reported (Auto-Detect). NULL = never detected.
ALTER TABLE device_profiles_items ADD COLUMN client_hdr INTEGER CHECK (client_hdr IS NULL OR client_hdr IN (0, 1));
ALTER TABLE device_profiles_items ADD COLUMN client_gamut TEXT CHECK (client_gamut IS NULL OR client_gamut IN ('srgb', 'p3', 'rec2020'));
ALTER TABLE device_profiles_items ADD COLUMN detected_at INTEGER;
