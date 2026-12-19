import type { ComponentType } from 'react'
import { DescribePage } from './DescribePage'
import { FacebookSpikePage } from './FacebookSpikePage'
import { LogPage } from './LogPage'
import { ScanPage } from './ScanPage'
import { SettingsPage } from './SettingsPage'
import { UploadPage } from './UploadPage'

export interface PageProps {
  /** True while the page is the visible one (pages stay mounted, so a running task keeps its state). */
  active: boolean
  navigate: (id: string) => void
}

export interface PageDef {
  id: string
  title: string
  component: ComponentType<PageProps>
  bottom?: boolean
}

export const PAGES: PageDef[] = [
  { id: 'scan', title: '1. Скан', component: ScanPage },
  { id: 'describe', title: '2. Описание', component: DescribePage },
  { id: 'upload', title: '3. Загрузка', component: UploadPage },
  { id: 'log', title: 'Журнал', component: LogPage },
  ...(import.meta.env.DEV ? [{ id: 'fb-spike', title: 'Facebook (spike)', component: FacebookSpikePage }] : []),
  { id: 'settings', title: 'Настройки', component: SettingsPage, bottom: true },
]
