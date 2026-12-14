/**
 * Web halves of the built-in modules. Importing a module registers its slot
 * implementations with webPlugins; the server manifest decides which ones show.
 * To add a module: create plugins/<id>/index.jsx that calls webPlugins.register({ id, slots })
 * and import it here.
 */
import './wol-power/index.jsx';
import './playtime-quota/index.jsx';
import './device-profiles/index.jsx';
