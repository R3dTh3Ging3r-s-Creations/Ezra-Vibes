import { useId, useState } from 'react';

export function PasswordField({
  label,
  value,
  set,
  creating = false,
  autocomplete,
  name,
}: {
  label: string;
  value?: string;
  set?: (v: string) => void;
  name?: string;
  creating?: boolean;
  autocomplete?: string;
}) {
  const [show, reveal] = useState(false);
  const id = useId();
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <span className="vibes-password">
        <input
          id={id}
          name={name}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          type={show ? 'text' : 'password'}
          autoComplete={autocomplete ?? (creating ? 'new-password' : 'current-password')}
          value={value}
          onChange={set ? (e) => set(e.target.value) : undefined}
        />
        <button
          type="button"
          onClick={() => reveal(!show)}
          aria-label={(show ? 'Hide ' : 'Show ') + label.toLowerCase()}
        >
          {show ? 'Hide' : 'Show'}
        </button>
      </span>
    </div>
  );
}
