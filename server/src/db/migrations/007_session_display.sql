-- HDR/SDR colour profiles (docs/HDR_COLOR_PROFILES.md). Additive.
-- device_profile_id: the Devices Profile entry the player chose for this
-- session (the plugin's table, so no foreign key; may point at a deleted row).
ALTER TABLE sessions ADD COLUMN device_profile_id INTEGER;
-- JSON { mode, effective, reason, warnings, host? }: the portal's resolution,
-- then the agent's answer. NULL = nothing resolved (module off, old agent).
ALTER TABLE sessions ADD COLUMN color_profile TEXT CHECK (color_profile IS NULL OR json_valid(color_profile));
