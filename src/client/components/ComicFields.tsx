import { useId } from 'react'
import { MAX_TITLE_LENGTH, type StartSide } from '../../shared/comicRecord'
import ChoiceGroup from './ChoiceGroup'

const START_SIDE_OPTIONS = [
  ['left', '左ページから'],
  ['right', '右ページから'],
] as const

export function TitleInput({
  value,
  onChange,
  placeholder,
  disabled = false,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  disabled?: boolean
}) {
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-semibold text-ink/80">
        作品タイトル（任意）
      </label>
      <input
        id={id}
        type="text"
        value={value}
        maxLength={MAX_TITLE_LENGTH}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="mt-2 w-full rounded-2xl border border-ink/10 bg-paper/80 px-4 py-3 text-sm shadow-sm focus:border-ink/40 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
      />
    </div>
  )
}

export function StartSidePicker({
  value,
  onChange,
  disabled = false,
}: {
  value: StartSide
  onChange: (value: StartSide) => void
  disabled?: boolean
}) {
  const labelId = useId()
  return (
    <div>
      <div id={labelId} className="text-sm font-semibold text-ink/80">1ページ目の位置</div>
      <ChoiceGroup
        labelledBy={labelId}
        options={START_SIDE_OPTIONS}
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
    </div>
  )
}
