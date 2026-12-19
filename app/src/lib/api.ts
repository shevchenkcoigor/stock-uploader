import { invoke } from '@tauri-apps/api/core'

export interface EventRow {
  id: number
  at: string
  command: string
  level: 'error' | 'warning' | 'info' | string
  filename: string | null
  message: string
}

export interface EventsPage {
  rows: EventRow[]
  total: number
}

export interface EventFilter {
  text?: string
  level?: string | null
  command?: string | null
  afterId?: number
  limit?: number
}

export interface StatusCount {
  status: string
  n: number
}

export const api = {
  statusSummary: () => invoke<StatusCount[]>('status_summary'),
  searchEvents: (filter: EventFilter) => invoke<EventsPage>('search_events', { filter }),
  eventCommands: () => invoke<string[]>('event_commands'),
}

export type ThemeMode = 'system' | 'light' | 'dark'

export interface Settings {
  dbPath: string
  sftpHost: string
  sftpPort: number
  sftpUser: string
  aiTitleLabel: string
  captionLimit: number
  captionWorkers: number
  captionPerCall: number
  claudePath: string
  theme: ThemeMode
}

export interface SettingsView {
  settings: Settings
  defaultDbPath: string
}

/** An unexpected SFTP server key, which has to be accepted before the app logs in. */
export interface HostKeyPrompt {
  host: string
  port: number
  keyType: string
  fingerprint: string
  /** The expected key: the one remembered earlier, or else the one built into the app for Adobe's server. */
  previousFingerprint: string
}

/**
 * Failures other than an unexpected key reject the command instead. A first key (for Adobe's server only the
 * built-in one) is remembered without asking: the `ok` message, or the rejection if the login then fails, names its fingerprint on a second line.
 */
export type SftpCheck = { kind: 'ok'; message: string } | { kind: 'hostKey'; prompt: HostKeyPrompt }

/**
 * Result of `check_claude`: `found` carries the path and version, `missing` says `claude` was not found
 * (the only case where installing is offered). Every other failure rejects with a Russian message.
 */
export type ClaudeCheckResult = { kind: 'found' | 'missing'; message: string }

export const settingsApi = {
  get: () => invoke<SettingsView>('get_settings'),
  save: (settings: Settings, password: string | null) => invoke<SettingsView>('save_settings', { settings, password }),
  checkClaude: () => invoke<ClaudeCheckResult>('check_claude'),
  /** Downloads and runs the official installer; may take minutes. Rejects with a Russian message. */
  installClaude: () => invoke<string>('install_claude'),
  /** Opens the browser to sign in; may take minutes. Rejects with a Russian message. */
  loginClaude: () => invoke<string>('login_claude'),
  checkSftp: () => invoke<SftpCheck>('check_sftp'),
  trustSftpHostKey: ({ host, port, fingerprint }: HostKeyPrompt) =>
    invoke<void>('trust_sftp_host_key', { host, port, fingerprint }),
}

export const notificationApi = {
  /**
   * Rejects with a Russian message when the notification cannot be shown. With `delaySecs` it comes later,
   * so the app can be switched away from first.
   */
  test: (delaySecs?: number) => invoke<void>('notification_test', { delaySecs }),
}

export interface ProblemFile {
  path: string
  error: string
  status: string
}

export interface ScanOutcome {
  found: number
  new: number
  known: number
  problems: number
  changedAfterUpload: string[]
  stopped: boolean
}

export interface ScanProgress {
  done: number
  total: number
  message: string
}

export interface ModelChoice {
  id: string
  note: string
}

export interface ModelList {
  models: ModelChoice[]
  selected: string
}

export interface CaptionReport {
  total: number
  captioned: number
  flagged: string[]
  errors: string[]
  stopped: boolean
}

export const captionApi = {
  models: () => invoke<ModelList>('caption_models'),
  /** Without names: every new file. With `redo`, files that already have a description are replaced. */
  start: (names: string[] | null, redo: boolean, model: string) =>
    invoke<CaptionReport>('caption_start', { names, redo, model }),
  cancel: () => invoke<void>('caption_cancel'),
}

export interface QueueFile {
  path: string
  filename: string
  status: string
  size: number
  error: string | null
}

export interface UploadReport {
  total: number
  uploaded: number
  failed: string[]
  error: string | null
  /** Why nothing was sent: the files have no up-to-date prepared copies yet. */
  blocked: string | null
  /** Why nothing was sent: the server's key has changed and has to be accepted first. */
  hostKey: HostKeyPrompt | null
  stopped: boolean
  /** Flat SFTP names sent successfully in this run. */
  uploadedFiles: string[]
}

export interface UploadProgress {
  done: number
  total: number
  message: string
  file: string
  sent: number
  size: number
}

/** What preparing the pending files (copies with the title and keywords embedded) did. */
export interface PrepareReport {
  total: number
  /** Copies written now. */
  prepared: number
  /** Copies that were already up to date. */
  current: number
  /** Metadata Adobe would not accept; nothing is written while there are any. */
  problems: string[]
  /** Files whose copy could not be written. */
  failed: string[]
  stopped: boolean
}

export interface PrepareProgress {
  done: number
  total: number
  file: string
}

export const uploadApi = {
  queue: () => invoke<QueueFile[]>('upload_queue'),
  prepare: () => invoke<PrepareReport>('upload_prepare'),
  start: () => invoke<UploadReport>('upload_start'),
  pause: () => invoke<void>('upload_pause'),
  markSubmitted: () => invoke<SubmittedReport>('upload_mark_submitted'),
  /** Marks only these uploaded files (flat SFTP names) as submitted. */
  markFilesSubmitted: (filenames: string[]) => invoke<SubmittedReport>('upload_mark_files_submitted', { filenames }),
  openPortal: () => invoke<void>('portal_open'),
  fillPortal: (options: PortalFillOptions) => invoke<PortalFillResult>('portal_fill', { ...options }),
  /** Fills uploaded files in the portal by their own category and ticks, one result per group. `files` limits it to those flat names. */
  fillPortalUploaded: (options: { files?: string[] | null; save: boolean; waitMinutes: number }) =>
    invoke<PortalGroupResult[]>('portal_fill_uploaded', { ...options }),
  /** Stops a running fill, including the wait for the files to appear in the portal. */
  cancelPortalFill: () => invoke<void>('portal_fill_cancel'),
  /** Opens the portal inside the main window over `bounds`; `window` means it fell back to a separate window. */
  openEmbeddedPortal: (bounds: PortalBounds) => invoke<PortalEmbedMode>('portal_embed_open', { bounds }),
  setEmbeddedPortalBounds: (bounds: PortalBounds) => invoke<void>('portal_embed_set_bounds', { bounds }),
  /** Hides the embedded view without closing it (the page is left, or a dialog must show above it). */
  hideEmbeddedPortal: () => invoke<void>('portal_embed_hide'),
  closeEmbeddedPortal: () => invoke<void>('portal_embed_close'),
}

/** Result of the Facebook spike publish. */
export interface FbSpikeResult {
  status: 'done' | 'error'
  steps: string[]
  error?: string | null
  postId: string | null
  postUrl: string | null
}

/** Debug spike: the Facebook group in a child webview over the main window. */
export const fbSpikeApi = {
  open: (bounds: PortalBounds) => invoke<void>('fb_spike_open', { bounds }),
  setBounds: (bounds: PortalBounds) => invoke<void>('fb_spike_set_bounds', { bounds }),
  hide: () => invoke<void>('fb_spike_hide'),
  close: () => invoke<void>('fb_spike_close'),
  publish: (text: string) => invoke<FbSpikeResult>('fb_spike_publish', { text }),
}

/** Logical px relative to the window content. */
export interface PortalBounds {
  x: number
  y: number
  width: number
  height: number
}

export type PortalEmbedMode = 'embedded' | 'window'

/** The portal's File type of a file; empty or unknown values are read as `photo` on the Rust side. */
export type ContentType = 'photo' | 'illustration'

/** Payload of the `portal-group` event: sent at the start and the end of each group. */
export interface PortalGroupEvent {
  category: string
  contentType: ContentType
  /** Flat SFTP file names, as the upload page lists them. */
  files: string[]
  /** `waiting`: the group's files are not in the portal yet; it is retried later and runs again. */
  status: 'running' | 'waiting' | 'done' | 'error'
  error?: string | null
  /** Flat SFTP names of the group's files that were not in the portal and were left out. */
  skipped: string[]
}

export interface PortalGroupResult {
  category: string
  contentType: ContentType
  files: string[]
  status: 'done' | 'error'
  steps: string[]
  error?: string | null
  /** Flat SFTP names left out because the portal does not list them. */
  skipped: string[]
}

export interface PortalFillOptions {
  category: string
  contentType: ContentType
  generativeAi: boolean
  fictional: boolean
  save: boolean
}

export interface PortalFillResult {
  status: 'done' | 'error'
  steps: string[]
  error?: string
  skipped: string[]
}

export interface SubmittedReport {
  count: number
}

export const scanApi = {
  /** Resolves to null when the folder has no JPEG files. */
  start: (folder: string, recursive: boolean) => invoke<ScanOutcome | null>('scan_start', { folder, recursive }),
  cancel: () => invoke<void>('scan_cancel'),
  problemFiles: () => invoke<ProblemFile[]>('problem_files'),
}

export const prefsApi = {
  get: (key: string, fallback: string | null = null) => invoke<string>('get_pref', { key, default: fallback }),
  set: (key: string, value: string) => invoke<void>('set_pref', { key, value }),
}

export const filesApi = {
  thumbnail: (path: string, side: number) => invoke<string | null>('thumbnail', { path, side }),
  open: (path: string) => invoke<void>('open_path', { path }),
  reveal: (path: string) => invoke<void>('reveal_path', { path }),
}

export interface FileRow {
  filename: string
  path: string
  size: number
  title: string
  keywords: string[]
  category: string
  contentType: ContentType
  /** «Created using generative AI» tick of this file. */
  generativeAi: boolean
  /** «People and Property are fictional»; counts only while `generativeAi` is true. */
  fictional: boolean
  status: string
  error: string | null
  updatedAt: string
}

/** Per-file portal ticks to change; a missing one stays as it is. */
export interface AiTicks {
  generativeAi?: boolean
  fictional?: boolean
}

export interface ApproveReport {
  count: number
}

export interface BulkResult {
  edited: number | null
  moved: number | null
}

export const describeApi = {
  files: () => invoke<FileRow[]>('describe_files'),
  /** False when the file is final (submitted) or not editable. */
  save: (
    filename: string,
    title: string,
    keywords: string[],
    category: string,
    contentType: ContentType | null = null,
    ticks: AiTicks = {},
  ) =>
    invoke<boolean>('save_metadata', {
      filename,
      title,
      keywords,
      category,
      contentType,
      generativeAi: ticks.generativeAi ?? null,
      fictional: ticks.fictional ?? null,
    }),
  bulk: (
    names: string[],
    tag: string,
    category: string | null,
    contentType: ContentType | null,
    status: string | null,
    ticks: AiTicks = {},
  ) =>
    invoke<BulkResult>('bulk_apply', {
      names,
      tag,
      category,
      contentType,
      status,
      generativeAi: ticks.generativeAi ?? null,
      fictional: ticks.fictional ?? null,
    }),
  setStatus: (names: string[], status: string) => invoke<ApproveReport>('set_files_status', { names, status }),
  approve: (names: string[] | null) => invoke<ApproveReport>('approve_files', { names }),
  imageSizes: (paths: string[]) => invoke<Array<[number, number]>>('image_sizes', { paths }),
}
