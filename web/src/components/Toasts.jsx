import { useToast } from '../AppContext.jsx';
import Icon from './Icon.jsx';

const ICONS = { success: 'check', warning: 'alert', error: 'alert', info: 'bell' };

export default function Toasts() {
  const { items, dismiss } = useToast();
  return (
    <div className="toasts" aria-live="polite" aria-relevant="additions">
      {items.map((t) => (
        <div key={t.id} className="toast" data-kind={t.kind} role={t.kind === 'error' ? 'alert' : 'status'}>
          <Icon name={ICONS[t.kind] ?? 'bell'} size={18} />
          <div className="grow">
            <div className="toast-title">{t.title}</div>
            {t.body ? <div className="toast-body">{t.body}</div> : null}
          </div>
          <button type="button" className="btn ghost sm icon" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
