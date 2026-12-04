import { describe, expect, test } from 'vitest'
import { FILES_MISSING_TEXT } from '../portal/select'
import { collapseIssues, dedupeLogin, hasRealErrors, issuesSummary, needsLogin, portalReason, type FillIssue } from './portalError'

describe('portalReason', () => {
  test('the not-found prefix is the one the portal script writes', () => {
    expect(portalReason(`${FILES_MISSING_TEXT} (просмотрено страниц: 2): c.jpg`).text).toBe('не найден на странице портала')
  })


  test('known errors get a short reason, the full text stays', () => {
    expect(portalReason('в портале нет файлов: c.jpg').text).toBe('не найден на странице портала')
    expect(portalReason('в портале нет файлов: c.jpg', 30).text).toBe('не найден за 30 мин')
    expect(portalReason('не та страница портала, не найдено: a').text).toBe('не та страница портала')
    expect(portalReason('окно портала на auth.adobe.com, войдите в аккаунт Adobe и откройте страницу Uploads').text).toBe(
      'окно портала не на Uploads: войдите в аккаунт',
    )
    expect(portalReason('не удалось открыть страницу Uploads: окно на https://x.adobe.com/en/dashboard').text).toBe(
      'не удалось открыть страницу Uploads',
    )
    expect(portalReason('окно портала не открыто').text).toBe('окно портала не открыто')
    const cases: Array<[string, string]> = [
      ['категория не установилась: select=1, кнопка «x»', 'категория не установилась'],
      ['нет выбора категории', 'категория не установилась'],
      ['категории «Food» нет в списке портала', 'категории нет в списке портала'],
      ['тип файла не установился: в портале «Фото»', 'тип файла не установился'],
      ['нет выбора типа файла', 'тип файла не установился'],
      ['типа файла «Видео» нет в списке портала', 'типа файла нет в списке портала'],
      ['после Save work портал показывает другое. x', 'после Save work значения изменились'],
      ['Save work не завершилась: кнопка осталась активной', 'Save work не завершилась'],
      ['страница вернула состояние другой задачи', 'портал ответил на другую задачу'],
      ['у файлов нет категории, они не отправлены', 'у файлов нет категории'],
      ['в портале не выбран ни один файл', 'в портале не выбраны файлы'],
      ['не удалось перезагрузить страницу портала', 'не удалось перезагрузить страницу портала'],
    ]
    for (const [error, text] of cases) expect(portalReason(error).text).toBe(text)
    expect(portalReason('Save work не завершилась').full).toBe('Save work не завершилась')
  })
  test('cancelled and unchecked are not errors', () => {
    expect(portalReason('отменено').kind).toBe('cancelled')
    expect(portalReason('не проверено: прогон остановлен').kind).toBe('unchecked')
    expect(portalReason('что-то странное').kind).toBe('error')
  })
  test('unknown text shows the first line', () => {
    const reason = portalReason('первая строка\nвторая')
    expect(reason.text).toBe('первая строка')
    expect(reason.full).toBe('первая строка\nвторая')
  })
  test('an empty error is a bare error', () => {
    expect(portalReason(null).text).toBe('ошибка')
  })
})

describe('issues', () => {
  const issue = (category: string, error: string) => ({ category, contentType: 'photo' as const, error })
  const issues = [issue('A', 'отменено'), issue('B', 'отменено'), issue('C', 'не та страница портала')]
  test('identical errors collapse with a count and group names', () => {
    const rows = collapseIssues(issues)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ count: 2, groups: ['A (фото)', 'B (фото)'], fulls: ['отменено'] })
    const many = collapseIssues(['a', 'b', 'c', 'd', 'a'].map((x) => issue('A', `неизвестно\n${x}`)))
    expect(many[0]?.fulls).toEqual(['неизвестно\na', 'неизвестно\nb', 'неизвестно\nc'])
  })
  test('the summary counts real errors and the unfinished apart', () => {
    expect(issuesSummary(issues)).toBe('Ошибок: 1 группа · не завершено: 2 группы')
    expect(issuesSummary([issue('A', 'отменено')])).toBe('Не завершено: 1 группа')
    expect(hasRealErrors([issue('A', 'отменено')])).toBe(false)
    expect(hasRealErrors(issues)).toBe(true)
  })
})

describe('needsLogin', () => {
  const issue = (error: string): FillIssue => ({ category: 'Animals', contentType: 'photo', error })
  test('is true for the sign-in error and false for others', () => {
    const login = 'окно портала на auth.adobe.com, войдите в аккаунт Adobe и откройте страницу Uploads'
    expect(needsLogin([issue('нет файлов'), issue(login)])).toBe(true)
    expect(needsLogin([issue('нет файлов')])).toBe(false)
  })
})

describe('dedupeLogin', () => {
  const login = 'окно портала на auth.adobe.com, войдите в аккаунт Adobe'
  const issue = (category: string, error: string): FillIssue => ({ category, contentType: 'photo', error })
  test('reports the sign-in once, without a group', () => {
    const out = dedupeLogin([issue('A', login), issue('B', login)])
    expect(out).toEqual([{ category: '', contentType: 'photo', error: login, runWide: true }])
    expect(issuesSummary(out)).toBe('Ошибка')
  })
  test('collapses only the sign-in issues and keeps the others', () => {
    const out = dedupeLogin([issue('A', login), issue('B', 'нет файлов'), issue('C', login), issue('D', 'отменено')])
    expect(out.map((x) => [x.category, x.runWide])).toEqual([['', true], ['B', undefined], ['D', undefined]])
    expect(issuesSummary(out)).toBe('Ошибок: 1 группа · не завершено: 1 группа')
  })
  test('an uncategorised group is still a group', () => {
    expect(issuesSummary([issue('', 'нет файлов')])).toBe('Ошибок: 1 группа')
  })
  test('keeps the issues when there is no sign-in', () => {
    const issues = [issue('A', 'нет файлов'), issue('B', 'отменено')]
    expect(dedupeLogin(issues)).toEqual(issues)
  })
})
