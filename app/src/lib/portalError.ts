import type { ContentType } from './api'
import { contentTypeName } from './contentTypes'

/** `error`: a real failure (red); `cancelled`: the user stopped the run; `unchecked`: the run stopped before this group. */
export type ReasonKind = 'error' | 'cancelled' | 'unchecked'

export interface Reason {
  kind: ReasonKind
  /** A short visible text. */
  text: string
  /** The complete original text, for the tooltip. */
  full: string
}

const CANCELLED = 'отменено'
const UNCHECKED_PREFIX = 'не проверено'
const MAX_UNKNOWN = 80
const MAX_FULLS = 3

const firstLine = (text: string): string => {
  const line = text.split('\n')[0]?.trim() ?? ''
  return line.length > MAX_UNKNOWN ? `${line.slice(0, MAX_UNKNOWN)}…` : line
}

/** Start of the error the backend gives when the portal window is on another site (the sign-in page). */
const OFF_SITE_PREFIX = 'окно портала на '

/** Whether one of the fill errors says the portal window is not on the portal (the panel then stays open for the sign-in). */
export const needsLogin = (issues: readonly FillIssue[]): boolean => issues.some((issue) => (issue.error ?? '').trim().startsWith(OFF_SITE_PREFIX))

/**
 * A sign-in page shows the same error for every group: it is reported once for the whole run (no group name).
 * Other issues stay in the list.
 */
export function dedupeLogin(issues: readonly FillIssue[]): FillIssue[] {
  const isLogin = (issue: FillIssue) => (issue.error ?? '').trim().startsWith(OFF_SITE_PREFIX)
  const login = issues.find(isLogin)
  if (!login) return [...issues]
  return [{ category: '', contentType: login.contentType, error: login.error, runWide: true }, ...issues.filter((issue) => !isLogin(issue))]
}

/**
 * Maps the error text of a portal group (written on the Rust and portal script side) to a short reason.
 * `waitMinutes` is how long the fill waited for the files to appear. Unknown texts show their first line.
 */
export function portalReason(error: string | null | undefined, waitMinutes?: number): Reason {
  const full = (error ?? '').trim()
  const make = (kind: ReasonKind, text: string): Reason => ({ kind, text, full })
  const starts = (...prefixes: string[]) => prefixes.some((prefix) => full.startsWith(prefix))
  if (full === '') return make('error', 'ошибка')
  if (full === CANCELLED) return make('cancelled', 'отменено')
  if (starts(UNCHECKED_PREFIX)) return make('unchecked', 'не проверено: прогон остановлен')
  if (starts('в портале нет файлов')) {
    return make('error', waitMinutes ? `не найден за ${waitMinutes} мин` : 'не найден на странице портала')
  }
  if (starts(OFF_SITE_PREFIX)) return make('error', 'окно портала не на Uploads: войдите в аккаунт')
  if (starts('не удалось открыть страницу Uploads')) return make('error', 'не удалось открыть страницу Uploads')
  if (starts('не та страница портала')) return make('error', 'не та страница портала')
  if (starts('не удалось перезагрузить страницу портала')) return make('error', 'не удалось перезагрузить страницу портала')
  if (starts('страница вернула состояние другой задачи')) return make('error', 'портал ответил на другую задачу')
  if (starts('у файлов нет категории')) return make('error', 'у файлов нет категории')
  if (starts('после Save work')) return make('error', 'после Save work значения изменились')
  if (starts('Save work не завершилась')) return make('error', 'Save work не завершилась')
  if (starts('Save work недоступна')) return make('error', 'Save work недоступна')
  if (/^категории «.*» нет в списке портала/.test(full)) return make('error', 'категории нет в списке портала')
  if (starts('нет выбора категории', 'категория не установилась')) return make('error', 'категория не установилась')
  if (/^типа файла «.*» нет в списке портала/.test(full)) return make('error', 'типа файла нет в списке портала')
  if (starts('нет выбора типа файла', 'тип файла не установился')) return make('error', 'тип файла не установился')
  if (starts('в портале не выбран ни один файл')) return make('error', 'в портале не выбраны файлы')
  return make('error', firstLine(full))
}

export interface FillIssue {
  category: string
  contentType: ContentType
  error: string | null | undefined
  /** An error of the whole run (not of one group): it is not counted as a group. */
  runWide?: boolean
}

export interface IssueRow {
  reason: Reason
  /** Up to three distinct full texts of the collapsed errors, for the tooltip. */
  fulls: string[]
  count: number
  /** «Animals (фото)» for each group with this reason. */
  groups: string[]
}

const groupName = (issue: FillIssue): string =>
  issue.category ? `${issue.category} (${contentTypeName(issue.contentType).toLowerCase()})` : ''

/** Identical errors collapse into one row with a count; rows keep the order of first appearance. */
export function collapseIssues(issues: readonly FillIssue[], waitMinutes?: number): IssueRow[] {
  const rows = new Map<string, IssueRow>()
  for (const issue of issues) {
    const reason = portalReason(issue.error, waitMinutes)
    const key = `${reason.kind}|${reason.text}`
    const row = rows.get(key) ?? { reason, fulls: [], count: 0, groups: [] }
    row.count += 1
    if (reason.full && !row.fulls.includes(reason.full) && row.fulls.length < MAX_FULLS) row.fulls.push(reason.full)
    const name = groupName(issue)
    if (name) row.groups.push(name)
    rows.set(key, row)
  }
  return Array.from(rows.values())
}

export function groupsWord(count: number): string {
  if (count % 10 === 1 && count % 100 !== 11) return 'группа'
  if (count % 10 >= 2 && count % 10 <= 4 && !(count % 100 >= 12 && count % 100 <= 14)) return 'группы'
  return 'групп'
}

/** «Ошибок: 5 групп» («Ошибка» for a run-wide error without a group), plus «не завершено: 2 группы» for cancelled and unchecked ones. */
export function issuesSummary(issues: readonly FillIssue[]): string {
  const kinds = issues.map((issue) => portalReason(issue.error).kind)
  const failed = issues.filter((issue, index) => kinds[index] === 'error' && !issue.runWide).length
  const runWide = issues.some((issue, index) => kinds[index] === 'error' && issue.runWide)
  const rest = kinds.filter((kind) => kind !== 'error').length
  const parts: string[] = []
  if (failed === 0 && runWide) parts.push('Ошибка')
  if (failed > 0) parts.push(`Ошибок: ${failed} ${groupsWord(failed)}`)
  if (rest > 0) parts.push(`${failed > 0 ? 'не завершено' : 'Не завершено'}: ${rest} ${groupsWord(rest)}`)
  return parts.join(' · ')
}

/** Whether any group failed for real (cancelled and unchecked ones are not failures). */
export const hasRealErrors = (issues: readonly FillIssue[]): boolean => issues.some((issue) => portalReason(issue.error).kind === 'error')
