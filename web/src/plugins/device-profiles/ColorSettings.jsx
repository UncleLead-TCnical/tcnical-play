/**
 * HDR/SDR colour part of a Devices Profile entry, the Auto-Detect button, and
 * the notice that says what a session will stream (docs/HDR_COLOR_PROFILES.md).
 */
import { useState } from 'react';
import { Alert, Button, Field, Pill, Segmented } from '../../components/ui.jsx';
import { COLOR_LIMITS, GAMUT_LABEL, MODE_OPTIONS, PRESETS, REASON_TEXT, WARNING_TEXT, detectDisplay, presetFor, resolveColor } from './colorProfile.js';

const nitsOrNull = (text, min, max) => {
  if (String(text ?? '').trim() === '') return { value: null, ok: true };
  const n = Number(text);
  return Number.isInteger(n) && n >= min && n <= max ? { value: n, ok: true } : { value: null, ok: false };
};

/** Form state for the colour fields; `color` is a stored profile's `color` (or undefined for a new one). */
export function useColorForm(color) {
  const [mode, setMode] = useState(color?.mode ?? 'auto');
  const [peakText, setPeakText] = useState(color?.hdrPeakNits ? String(color.hdrPeakNits) : '');
  const [whiteText, setWhiteText] = useState(color?.sdrWhiteNits ? String(color.sdrWhiteNits) : '');
  // undefined = unchanged since load; null = cleared; object = new detection.
  const [detected, setDetected] = useState(undefined);
  const peak = nitsOrNull(peakText, COLOR_LIMITS.minPeakNits, COLOR_LIMITS.maxPeakNits);
  const white = nitsOrNull(whiteText, COLOR_LIMITS.minSdrWhiteNits, COLOR_LIMITS.maxSdrWhiteNits);
  const client = detected === undefined ? { hdr: color?.clientHdr ?? null, gamut: color?.clientGamut ?? null } : detected ?? { hdr: null, gamut: null };
  return {
    mode,
    setMode,
    peakText,
    setPeakText,
    whiteText,
    setWhiteText,
    peak,
    white,
    client,
    detected,
    setDetected,
    valid: peak.ok && white.ok,
    applyPreset(id) {
      const p = PRESETS.find((x) => x.id === id);
      if (!p) return;
      setMode(p.mode);
      setPeakText(p.hdrPeakNits ? String(p.hdrPeakNits) : '');
      setWhiteText(p.sdrWhiteNits ? String(p.sdrWhiteNits) : '');
    },
    /** Body fields for POST/PUT /profiles. */
    body() {
      return {
        colorMode: mode,
        hdrPeakNits: peak.value,
        sdrWhiteNits: white.value,
        ...(detected === undefined ? {} : { detected: detected ? { hdr: detected.hdr, gamut: detected.gamut } : null }),
      };
    },
  };
}

/** "HDR (auto)", "SDR", ... for list rows. */
export function colorBadge(color) {
  const r = resolveColor({ mode: color?.mode, clientHdr: color?.clientHdr ?? null }, null);
  const label = r.effective === 'hdr' ? 'HDR' : r.effective === 'sdr' ? 'SDR' : 'HDR/SDR';
  return { label: r.mode === 'auto' ? `${label} · auto` : label, color: r.effective === 'hdr' ? 'blue' : 'gray' };
}

/** Auto-Detect button; `onDetected` gets the result of detectDisplay(). */
export function AutoDetectButton({ onDetected, detect = detectDisplay }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      onDetected(await detect());
    } catch (err) {
      setError(err?.message || 'Detection failed');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack tight">
      <div>
        <Button icon="monitor" onClick={run} loading={busy}>
          Auto-Detect this screen
        </Button>
      </div>
      <span className="small muted">Run it on the device you will play on. It reads the screen size, refresh rate and HDR support from this browser.</span>
      {error ? <span className="small danger-text">{error}</span> : null}
    </div>
  );
}

export function DetectionSummary({ result }) {
  if (!result) return null;
  const hdr = result.hdr === true ? 'HDR screen' : result.hdr === false ? 'SDR screen' : 'HDR unknown';
  return (
    <Alert kind={result.notes.length ? 'warning' : 'success'} title="Detected on this device">
      <span>
        {result.width && result.height ? `${result.width} × ${result.height}` : 'size unknown'} · {result.refreshHz ? `${result.refreshHz} Hz` : 'rate unknown'} · {hdr}
        {result.gamut ? ` · ${GAMUT_LABEL[result.gamut]}` : ''}
      </span>
      {result.notes.map((n) => (
        <span key={n} className="small">
          {n}
        </span>
      ))}
    </Alert>
  );
}

/** Mode, preset and brightness inputs. */
export function ColorFields({ form }) {
  const preset = presetFor({ mode: form.mode, hdrPeakNits: form.peak.value, sdrWhiteNits: form.white.value });
  const hdrPossible = form.mode !== 'sdr';
  return (
    <fieldset className="stack tight color-fields">
      <legend className="strong">Colour (HDR / SDR)</legend>
      <div className="field">
        <span>Colour mode</span>
        <Segmented label="Colour mode" options={MODE_OPTIONS} value={form.mode} onChange={form.setMode} />
        <span className="hint">
          {form.mode === 'auto'
            ? 'Auto: HDR when this device and the gaming PC both support it, otherwise SDR.'
            : form.mode === 'hdr'
              ? 'Always HDR when the gaming PC supports it.'
              : 'Always SDR, even on an HDR screen (lower bandwidth, no washed-out colours).'}
        </span>
      </div>
      <Field label="Preset">
        <select className="input" value={preset} onChange={(e) => form.applyPreset(e.target.value)}>
          {PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
          <option value="custom" disabled={preset !== 'custom'}>
            Custom
          </option>
        </select>
      </Field>
      {hdrPossible ? (
        <div className="form-grid">
          <Field
            label="HDR peak brightness (nits)"
            hint="The brightest your screen gets. Use it as the peak in a game's HDR calibration. Empty = not set."
            error={form.peak.ok ? null : `Enter ${COLOR_LIMITS.minPeakNits} to ${COLOR_LIMITS.maxPeakNits}, or leave empty.`}
          >
            <input className="input" inputMode="numeric" value={form.peakText} placeholder="e.g. 600" onChange={(e) => form.setPeakText(e.target.value)} />
          </Field>
          <Field
            label="SDR content brightness (nits)"
            hint="How bright the desktop and SDR games look while HDR is on (Windows: 80 = darkest, 480 = brightest). Empty = leave as is."
            error={form.white.ok ? null : `Enter ${COLOR_LIMITS.minSdrWhiteNits} to ${COLOR_LIMITS.maxSdrWhiteNits}, or leave empty.`}
          >
            <input className="input" inputMode="numeric" value={form.whiteText} placeholder="e.g. 200" onChange={(e) => form.setWhiteText(e.target.value)} />
          </Field>
        </div>
      ) : null}
      <span className="small muted">
        This device:{' '}
        {form.client.hdr === true ? 'HDR screen detected' : form.client.hdr === false ? 'SDR screen detected' : 'HDR not detected yet (use Auto-Detect)'}
        {form.client.gamut ? `, ${GAMUT_LABEL[form.client.gamut]}` : ''}.
      </span>
    </fieldset>
  );
}

/**
 * What a session streams and what to set in Moonlight.
 * @param {{ resolved: { effective, reason, warnings }, title?: string }} props
 */
export function ColorNotice({ resolved, title = 'Colour' }) {
  if (!resolved) return null;
  const [label, why, todo] = REASON_TEXT[resolved.reason] ?? [resolved.effective.toUpperCase(), '', ''];
  const warnings = (resolved.warnings ?? []).filter((w) => w !== resolved.reason && WARNING_TEXT[w]);
  return (
    <section className="color-notice stack tight" data-effective={resolved.effective} aria-label="Colour mode">
      <div className="row between">
        <strong>{title}</strong>
        <span role="status">
          <Pill color={resolved.effective === 'hdr' ? 'blue' : 'gray'}>{label}</Pill>
        </span>
      </div>
      {why ? <span className="small">{why}</span> : null}
      {todo ? <span className="small strong">{todo}</span> : null}
      {warnings.map((w) => (
        <span key={w} className="small muted">
          {WARNING_TEXT[w]}
        </span>
      ))}
      {resolved.effective === 'hdr' ? (
        <span className="small muted">HDR streams 10-bit video: allow about 20 % more bandwidth than SDR at the same resolution and refresh rate.</span>
      ) : null}
    </section>
  );
}
