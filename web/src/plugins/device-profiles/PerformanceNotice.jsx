/**
 * Gaming performance notice. Always visible; border, icon and badge change
 * with the load of the display passed in (see displayLoad.js).
 */
import Icon from '../../components/Icon.jsx';
import { Pill } from '../../components/ui.jsx';
import { assessDisplay } from './displayLoad.js';

export const LOOK = {
  unknown: { icon: 'info', color: 'gray', badge: 'No display set' },
  standard: { icon: 'info', color: 'green', badge: 'Standard load' },
  elevated: { icon: 'alert', color: 'amber', badge: 'Elevated load' },
  high: { icon: 'alert', color: 'red', badge: 'High load' },
};

/** What to lower first, based on which part is demanding. */
export function advice(a) {
  if (a.level === 'unknown' || a.level === 'standard') {
    return 'If games stutter or the stream is not smooth, lower the resolution or refresh rate.';
  }
  const steps = [];
  if (a.resolution === 'high') steps.push('a 1440p-class resolution');
  else if (a.resolution === 'elevated') steps.push('a 1080p-class resolution');
  if (a.refresh === 'high' || a.refresh === 'elevated') steps.push('60 Hz');
  return `If games stutter or the stream is not smooth, step down to ${steps.join(' or ')}.`;
}

function loadText(relative) {
  if (relative === null || relative < 1.25) return null;
  const times = relative < 10 ? Math.round(relative * 10) / 10 : Math.round(relative);
  return `About ${times}× the pixels per second of 1080p at 60 Hz.`;
}

export default function PerformanceNotice({ display }) {
  const a = assessDisplay(display ?? {});
  const look = LOOK[a.level];
  const load = loadText(a.relative);
  return (
    <section className="perf-notice" data-level={a.level} aria-label="Gaming performance">
      <Icon name={look.icon} size={20} />
      <div className="stack tight grow">
        <div className="row between">
          <strong>Gaming performance</strong>
          {/* Only the badge is live: a screen reader hears the level change, not the whole text on every key. */}
          <span role="status">
            <Pill color={look.color}>{look.badge}</Pill>
          </span>
        </div>
        {load ? <span className="strong">{load}</span> : null}
        <span>
          Higher resolutions and refresh rates put more load on the GPU and video encoder, leave less time per frame, use more power and heat, and need
          more streaming bandwidth, which can add latency.
        </span>
        <span>{advice(a)}</span>
      </div>
    </section>
  );
}
