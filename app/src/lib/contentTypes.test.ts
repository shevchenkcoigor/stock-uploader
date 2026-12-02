import { expect, test } from 'vitest'
import { CONTENT_TYPE_OPTIONS, contentTypeName } from './contentTypes'

test('names both types in Russian, photo first', () => {
  expect(CONTENT_TYPE_OPTIONS.map((option) => option.value)).toEqual(['photo', 'illustration'])
  expect(contentTypeName('photo')).toBe('Фото')
  expect(contentTypeName('illustration')).toBe('Иллюстрация')
})
