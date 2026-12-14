/**
 * Small UI primitives shared by every view.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.jsx';
import { useLayer } from '../lib/layers.js';
import { linkClick } from '../lib/router.js';

export function Button({ variant, size, block, icon, loading, children, className = '', type = 'button', ...rest }) {
  const cls = ['btn', variant, size, block ? 'block' : '', !children && icon ? 'icon' : '', className].filter(Boolean).join(' ');
  return (
    <button type={type} className={cls} disabled={loading || rest.disabled} aria-busy={loading || undefined} {...rest}>
      {loading ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={size === 'sm' ? 15 : 17} /> : null}
      {children}
    </button>
  );
}

/** In-app link that uses the history router. */
export function Link({ to, children, className, onClick, ...rest }) {
  return (
    <a
      href={to}
      className={className}
      {...rest}
      onClick={(e) => {
        onClick?.(e);
        linkClick(e, to);
      }}
    >
      {children}
    </a>
  );
}

export function Pill({ color = 'gray', pulse, children, title }) {
  return (
    <span className={`pill ${color}${pulse ? ' pulse' : ''}`} title={title}>
      <span className="dot" aria-hidden="true" />
      {children}
    </span>
  );
}

export function Spinner({ large, label = 'Loading' }) {
  return <span className={`spinner${large ? ' lg' : ''}`} role="status" aria-label={label} />;
}

export function LoadingBlock({ label = 'Loading…' }) {
  return (
    <div className="empty">
      <Spinner large />
      <span>{label}</span>
    </div>
  );
}

export function Alert({ kind = 'info', title, children, action }) {
  const icon = { error: 'alert', warning: 'alert', success: 'check', info: 'info' }[kind];
  return (
    <div className={`alert ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      <Icon name={icon} size={18} />
      <div className="grow stack tight">
        {title ? <strong>{title}</strong> : null}
        {children ? <div>{children}</div> : null}
      </div>
      {action}
    </div>
  );
}

/** Shows an ApiError (or any Error) with its user-facing message. */
export function ErrorAlert({ error, onRetry }) {
  if (!error) return null;
  return (
    <Alert
      kind="error"
      action={
        onRetry ? (
          <Button size="sm" variant="ghost" onClick={onRetry} icon="refresh">
            Retry
          </Button>
        ) : null
      }
    >
      {error.message || String(error)}
    </Alert>
  );
}

export function Empty({ icon = 'info', title, children, action }) {
  return (
    <div className="empty">
      <Icon name={icon} size={30} />
      {title ? <strong className="strong">{title}</strong> : null}
      {children ? <div className="small">{children}</div> : null}
      {action}
    </div>
  );
}

/**
 * Accessible modal dialog. Closes on Escape and backdrop click (unless `locked`).
 * Rendered into <body>: an ancestor with a filter, transform or backdrop-filter
 * (the top bar has one) would otherwise capture "position: fixed" and push the
 * dialog off-centre.
 */
export function Modal({ title, subtitle, onClose, children, footer, wide, locked, labelledBy }) {
  const ref = useRef(null);
  const autoId = useId();
  const titleId = labelledBy ?? `${autoId}-title`;

  useEffect(() => {
    const prev = document.activeElement;
    const node = ref.current;
    // After a touch, focusing a field would pop up the on-screen keyboard over the dialog.
    const touch = document.documentElement.dataset.input === 'touch';
    const focusable = node?.querySelector(touch ? '[data-autofocus]' : '[data-autofocus], input, select, textarea, button:not([data-close])');
    (focusable ?? node)?.focus?.();
    return () => prev?.focus?.();
  }, []);
  useLayer(locked ? null : onClose);

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !locked) onClose?.();
      }}
    >
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1}>
        <div className="modal-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          {onClose && !locked ? <Button variant="ghost" size="sm" icon="x" aria-label="Close" data-close onClick={onClose} /> : null}
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

/** Yes/no confirmation built on Modal. */
export function ConfirmDialog({ title, children, confirmLabel = 'Confirm', danger, onConfirm, onCancel, busy }) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="muted">{children}</div>
    </Modal>
  );
}

export function Field({ label, hint, error, children, className = '' }) {
  return (
    <label className={`field ${className}`}>
      <span>{label}</span>
      {children}
      {error ? <span className="error">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

export function Tabs({ tabs, active, onChange, label = 'Sections' }) {
  const ref = useRef(null);
  // Keep the chosen tab in view when the row is wider than the screen.
  useEffect(() => {
    const row = ref.current;
    const tab = row?.querySelector('[aria-selected="true"]');
    if (tab) row.scrollLeft = tab.offsetLeft - row.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
  }, [active]);
  return (
    <div className="tabs" role="tablist" aria-label={label} ref={ref}>
      {tabs.map((t) => (
        <button key={t.id} role="tab" type="button" aria-selected={active === t.id} onClick={() => onChange(t.id)}>
          {t.icon ? <Icon name={t.icon} size={16} /> : null}
          {t.label}
          {t.badge ? <span className="badge">{t.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Segmented({ options, value, onChange, label }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Progress meter; `value` and `max` in the same unit. max null = unlimited (empty bar). */
export function Meter({ value, max, label }) {
  const pct = max ? Math.min(100, Math.round((value / max) * 100)) : 0;
  const cls = max && value >= max ? 'over' : max && pct >= 80 ? 'warn' : '';
  return (
    <div className={`meter ${cls}`} role="meter" aria-valuemin={0} aria-valuemax={max ?? undefined} aria-valuenow={value} aria-label={label}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Avatar({ user, size = 32 }) {
  const [broken, setBroken] = useState(false);
  const name = user?.windowsDisplayName || user?.name || user?.email || '?';
  if (user?.avatarUrl && !broken) {
    return (
      <img
        className="avatar"
        src={user.avatarUrl}
        alt=""
        width={size}
        height={size}
        style={{ width: size, height: size }}
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span className="avatar" style={{ width: size, height: size }} aria-hidden="true">
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** Copy-to-clipboard button. */
export function CopyButton({ text, label = 'Copy', size = 'sm' }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size={size}
      icon={done ? 'check' : 'copy'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* clipboard blocked: nothing to do */
        }
      }}
    >
      {done ? 'Copied' : label}
    </Button>
  );
}

export function Kpi({ label, value, icon, alerting, hint }) {
  return (
    <div className={`card flat kpi${alerting ? ' alerting' : ''}`}>
      <span className="kpi-label">
        {icon ? <Icon name={icon} size={15} /> : null}
        {label}
      </span>
      <span className="kpi-value">{value}</span>
      {hint ? <span className="tiny faint">{hint}</span> : null}
    </div>
  );
}
