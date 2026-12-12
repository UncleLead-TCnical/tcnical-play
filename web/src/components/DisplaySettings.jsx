/**
 * "Display & controller" settings: tablet & handheld mode for this device and
 * the account, controller navigation, and what was detected.
 */
import { useState } from 'react';
import { useUiProfile } from '../UiProfileContext.jsx';
import { useToast } from '../AppContext.jsx';
import { Alert, Modal, Segmented } from './ui.jsx';

const DEVICE_OPTIONS = [
  { value: 'auto', label: 'Automatic' },
  { value: 'standard', label: 'Standard' },
  { value: 'tablet', label: 'Tablet & handheld' },
];

const SOURCE_TEXT = {
  'server-off': 'turned off by the admin',
  device: 'chosen on this device',
  account: 'your account default',
  'auto-touch': 'touch screen detected',
  'auto-controller': 'controller detected',
  default: 'mouse & keyboard detected',
};

/** Field look for a button group: a <label> would hand its text to the first button. */
function GroupField({ label, hint, children }) {
  return (
    <div className="field">
      <span>{label}</span>
      {children}
      <span className="hint">{hint}</span>
    </div>
  );
}

export const CONTROLLER_HELP = [
  ['D-pad / left stick', 'Move between buttons'],
  ['A / Cross', 'Select'],
  ['B / Circle', 'Back / close'],
  ['LB / RB', 'Previous / next page'],
  ['X / Square', 'Open your live session'],
  ['Y / Triangle', 'Jump to a text field (shows the on-screen keyboard)'],
  ['Start / Menu', 'Quick-action bar'],
];

export default function DisplaySettings({ onClose }) {
  const ui = useUiProfile();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const off = ui.serverMode === 'off';

  async function saveTabletMode(enabled) {
    setSaving(true);
    try {
      await ui.setForceTabletMode(enabled);
      toast.success?.(enabled ? 'Windows tablet mode will be forced from your next session' : 'Windows tablet mode will no longer be forced');
    } catch (err) {
      toast.error(err, 'Could not save');
    } finally {
      setSaving(false);
    }
  }

  async function saveAccount(value) {
    setSaving(true);
    try {
      await ui.setAccountPref(value);
      toast.success?.('Saved for your account');
    } catch (err) {
      toast.error(err, 'Could not save');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="Display & controller" subtitle={`Now: ${ui.profile === 'tablet' ? 'Tablet & handheld' : 'Standard'} (${SOURCE_TEXT[ui.source] ?? ui.source})`} onClose={onClose}>
      <div className="stack">
        {off ? <Alert kind="info">Tablet & handheld mode is turned off on this server.</Alert> : null}
        <GroupField label="This device" hint="Only this browser. Automatic follows your account, then the screen and controller.">
          <Segmented label="Layout on this device" options={DEVICE_OPTIONS} value={ui.devicePref ?? 'auto'} onChange={(v) => ui.setDevicePref(v === 'auto' ? null : v)} />
        </GroupField>
        <GroupField label="Account default" hint="Used on devices where you have not chosen a layout.">
          <Segmented label="Account default layout" options={DEVICE_OPTIONS} value={ui.accountPref} onChange={(v) => !saving && v !== ui.accountPref && saveAccount(v)} />
        </GroupField>
        {ui.hostTabletMode ? (
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={ui.forceTabletMode} disabled={saving} onChange={(e) => saveTabletMode(e.target.checked)} /> Force Windows tablet mode on the gaming PC
            </label>
            <span className="hint">
              For tablets with a stylus and no keyboard. Applies from your next session and is undone when it ends. Windows 10 switches to tablet
              mode; Windows 11 has no tablet mode, so you get its touch settings (touch keyboard, touch-friendly taskbar and file selection).
            </span>
          </div>
        ) : null}
        <label className="check">
          <input type="checkbox" checked={ui.controllerNav} disabled={off} onChange={(e) => ui.setControllerNav(e.target.checked)} /> Navigate the portal with a game controller
        </label>
        <div className="small muted">
          Touch screen: {ui.touchFirst ? 'yes' : 'no'} · Controller: {ui.gamepad ? ui.gamepadName ?? 'connected' : 'none (press any button to connect)'}
        </div>
        <div className="small muted">
          The portal ignores the controller while Moonlight or a game is in front, so the pad only ever drives one of them.
          {ui.hostTouchHelpers ? ' Sessions started from tablet mode also turn on the touch keyboard on the gaming PC.' : ''}
        </div>
        <table className="table compact" aria-label="Controller buttons">
          <tbody>
            {CONTROLLER_HELP.map(([button, action]) => (
              <tr key={button}>
                <td className="strong">{button}</td>
                <td>{action}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}
