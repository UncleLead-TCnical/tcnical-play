/**
 * Built-in modules. To add a module: create server/src/plugins/<id>/index.js
 * with definePlugin(), import it here, add its id to PLUGINS_ENABLED and its
 * PLUGIN_<ID>_* settings to the env file. See docs/PLUGINS.md.
 */
import wolPower from './wol-power/index.js';
import playtimeQuota from './playtime-quota/index.js';
import deviceProfiles from './device-profiles/index.js';

export const builtInPlugins = [wolPower, playtimeQuota, deviceProfiles];
