import type { AccentColor, ThemeMode } from '@shared/types'

/** 浅色系的主题：界面是浅色底、深色字，主题色也要用压暗的版本才看得清 */
export const LIGHT_THEMES: ThemeMode[] = ['light', 'sakura', 'paper']

export interface ThemePreset {
  key: ThemeMode
  label: string
  desc: string
  /** 设置页里预览卡片的小色块：面板底色和混合用的点/线颜色 */
  preview: string
  dark: boolean
}

export const THEMES: ThemePreset[] = [
  { key: 'dark', label: '深色', desc: '默认，长时间写作更护眼', preview: '#06080d', dark: true },
  { key: 'light', label: '浅色', desc: '明亮环境或白天使用', preview: '#eef2f8', dark: false },
  { key: 'midnight', label: '午夜蓝', desc: '深蓝底色，适合晚上沉浸写作', preview: '#05080f', dark: true },
  { key: 'forest', label: '墨绿', desc: '深绿底色，安静耐看', preview: '#050c09', dark: true },
  { key: 'sakura', label: '樱粉', desc: '粉色底色，和头像同款', preview: '#fbe5ef', dark: false },
  { key: 'paper', label: '暖纸', desc: '米黄纸色，白天也舒服', preview: '#efe6d2', dark: false }
]

export const ACCENTS: { key: AccentColor; label: string; color: string }[] = [
  { key: 'amber', label: '琥珀', color: '#f0b45c' },
  { key: 'blue', label: '海蓝', color: '#6ea8ff' },
  { key: 'green', label: '青绿', color: '#5fce9a' },
  { key: 'violet', label: '紫罗兰', color: '#b18cff' },
  { key: 'rose', label: '玫瑰', color: '#ff8fb3' },
  { key: 'cyan', label: '青蓝', color: '#5fd3e8' },
  { key: 'red', label: '赤红', color: '#ff7d6e' },
  { key: 'pink', label: '桃粉', color: '#ff86b8' },
  { key: 'indigo', label: '靛蓝', color: '#8c9bff' },
  { key: 'orange', label: '橙橘', color: '#ff9c6b' }
]

/**
 * 把主题写到页面根元素上：
 * - data-theme：具体是哪套主题，决定底色、面板色、文字色
 * - data-scheme：深色系还是浅色系，决定主题色用亮版还是压暗的版本
 * - data-accent：主题色
 */
export function applyThemeToDom(theme?: string, accent?: string): void {
  const t = (theme || 'dark') as ThemeMode
  const d = document.documentElement.dataset
  d.theme = t
  d.scheme = LIGHT_THEMES.includes(t) ? 'light' : 'dark'
  d.accent = accent || 'amber'
}
