/**
 * Text field with a searchable suggestion list. Free text is always allowed:
 * the list only helps, the parent validates `value`.
 */
import { useId, useRef, useState } from 'react';
import { searchOptions } from './displayLoad.js';

export default function ComboBox({ label, hint, error, value, onChange, options, inputMode, placeholder }) {
  const id = useId();
  const inputRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(false); // filter only by what was typed since opening
  const [active, setActive] = useState(-1);
  const shown = typed ? searchOptions(options, value) : options;
  const expanded = open && shown.length > 0;

  const show = () => {
    if (open) return;
    setOpen(true);
    setTyped(false);
    setActive(-1);
  };
  const pick = (option) => {
    onChange(option.value);
    inputRef.current?.focus();
    setOpen(false);
  };

  function onKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!expanded) return show();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = active < 0 ? (step > 0 ? 0 : shown.length - 1) : (active + step + shown.length) % shown.length;
      setActive(next);
      document.getElementById(`${id}-${next}`)?.scrollIntoView?.({ block: 'nearest' });
    } else if (e.key === 'Enter' && expanded && active >= 0) {
      e.preventDefault(); // choose, do not submit the form
      pick(shown[active]);
    } else if (e.key === 'Escape' && expanded) {
      e.stopPropagation(); // close the list, not the dialog around it
      setOpen(false);
    }
    return undefined;
  }

  return (
    <div
      className="field combo"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        ref={inputRef}
        className="input"
        role="combobox"
        autoComplete="off"
        inputMode={inputMode}
        placeholder={placeholder}
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded ? `${id}-list` : undefined}
        aria-activedescendant={expanded && active >= 0 ? `${id}-${active}` : undefined}
        aria-describedby={`${id}-hint`}
        aria-invalid={error ? true : undefined}
        value={value}
        onClick={show}
        onKeyDown={onKeyDown}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setTyped(true);
          setActive(-1);
        }}
      />
      {expanded ? (
        <div className="combo-list" role="listbox" id={`${id}-list`} aria-label={label}>
          {shown.map((o, i) => (
            <button key={o.value} id={`${id}-${i}`} type="button" role="option" tabIndex={-1} aria-selected={i === active} onClick={() => pick(o)}>
              <span className="strong">{o.value.replace('x', ' × ')}</span> <span className="muted">{o.label}</span>
            </button>
          ))}
        </div>
      ) : null}
      <span id={`${id}-hint`} className={error ? 'error' : 'hint'}>
        {error || hint}
      </span>
    </div>
  );
}
