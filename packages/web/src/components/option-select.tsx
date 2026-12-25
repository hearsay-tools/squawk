import type { ComponentProps, ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

export interface SelectOption {
  value: string
  label: ReactNode
  disabled?: boolean
}

/**
 * Radix reserves the empty string to mean "no value", so an item cannot carry it. Callers keep
 * `''` as their "inherit / default" choice; this token stands in for it inside Radix only.
 */
const EMPTY = '\u0000empty'

const toRadix = (value: string) => (value === '' ? EMPTY : value)
const fromRadix = (value: string) => (value === EMPTY ? '' : value)

type TriggerProps = Omit<ComponentProps<typeof SelectTrigger>, 'value' | 'onChange' | 'children' | 'disabled'>

/**
 * The shared Radix select fed from a flat option list, for the controls that used native
 * `<select>` elements. `value` and `onValueChange` speak the caller's strings, `''` included; a
 * `value` that no option carries shows `placeholder`. Every other prop lands on the trigger, which
 * also reports the current value as `data-value` for tests.
 */
export function OptionSelect({
  value,
  onValueChange,
  options,
  disabled,
  placeholder,
  contentClassName,
  ...trigger
}: TriggerProps & {
  value: string | number
  onValueChange: (value: string) => void
  options: readonly SelectOption[]
  disabled?: boolean
  placeholder?: string
  contentClassName?: string
}) {
  const current = String(value)
  const known = options.some((option) => option.value === current)
  return (
    <Select
      value={known ? toRadix(current) : ''}
      onValueChange={(next) => onValueChange(fromRadix(next))}
      {...(disabled === undefined ? {} : { disabled })}
    >
      <SelectTrigger data-value={current} {...trigger}>
        <SelectValue {...(placeholder === undefined ? {} : { placeholder })} />
      </SelectTrigger>
      <SelectContent {...(contentClassName === undefined ? {} : { className: contentClassName })}>
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={toRadix(option.value)}
            data-value={option.value}
            {...(option.disabled ? { disabled: true } : {})}
          >
            {typeof option.label === 'string' ? <span data-slot="select-text">{option.label}</span> : option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
