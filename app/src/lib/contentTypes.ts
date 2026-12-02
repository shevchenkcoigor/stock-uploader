import type { ContentType } from './api'

/** The portal's File type choices, in the order the selects list them. */
export const CONTENT_TYPE_OPTIONS: ReadonlyArray<{ value: ContentType; name: string }> = [
  { value: 'photo', name: 'Фото' },
  { value: 'illustration', name: 'Иллюстрация' },
]

export const contentTypeName = (value: ContentType): string =>
  CONTENT_TYPE_OPTIONS.find((option) => option.value === value)?.name ?? value
