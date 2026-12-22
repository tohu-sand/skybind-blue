type ChoiceGroupProps<T extends string> = {
  labelledBy: string
  options: readonly (readonly [value: T, label: string])[]
  value: T
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
}

export default function ChoiceGroup<T extends string>({
  labelledBy,
  options,
  value,
  onChange,
  disabled = false,
  className = '',
}: ChoiceGroupProps<T>) {
  return (
    <div
      role="group"
      aria-labelledby={labelledBy}
      className={`mt-2 flex gap-2 ${className}`}
    >
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          disabled={disabled}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={`rounded-full px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.25em] transition disabled:cursor-not-allowed disabled:opacity-50 ${
            value === option
              ? 'bg-ink text-paper'
              : 'border border-ink/10 bg-paper/70 text-ink/70'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
