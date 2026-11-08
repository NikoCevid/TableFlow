export interface SwitchProps {
  /** What is switched, for assistive technology ("Espresso"). */
  readonly label: string;
  readonly checked: boolean;
  /** The state in words, shown on the switch: never colour alone. */
  readonly onText: string;
  readonly offText: string;
  readonly busy?: boolean;
  readonly onChange: (checked: boolean) => void;
}

/** A large on/off switch for a finger (at least 44 px high). */
export function Switch({ label, checked, onText, offText, busy = false, onChange }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={busy}
      className={`tf-switch${checked ? ' tf-switch--on' : ''}`}
      onClick={() => {
        onChange(!checked);
      }}
    >
      <span className="tf-switch__thumb" aria-hidden="true" />
      <span className="tf-switch__text">{checked ? onText : offText}</span>
    </button>
  );
}
