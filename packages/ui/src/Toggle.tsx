/** A row-sized on/off control. The visual switch is decorative; the button itself carries the switch state. */
export default function Toggle({
  checked, onChange, label, description, disabled, className = "", style,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: React.ReactNode;
  description?: React.ReactNode;
  disabled?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} className={`route tog${className ? ` ${className}` : ""}`} style={style} onClick={() => onChange(!checked)}>
      <div><b style={{ fontWeight: 500 }}>{label}</b>{description != null && <small>{description}</small>}</div>
      <span className={`tg ${checked ? "on" : ""}`} aria-hidden="true" />
    </button>
  );
}
