import { BrowserWindow, nativeTheme } from 'electron'
import type { ThemeMode } from '@shared/types'

/** 浅色系的主题：标题栏/边框用浅色，窗口底色也用浅色 */
const LIGHT_THEMES: ThemeMode[] = ['light', 'sakura', 'paper']

/** 各主题的窗口底色（和界面底色一致，标题栏自绘也用它） */
const THEME_BG: Record<string, string> = {
  dark: '#06080d',
  light: '#eef2f8',
  midnight: '#05080f',
  forest: '#050c09',
  sakura: '#fbe5ef',
  paper: '#efe6d2'
}

let currentTheme = 'dark'

/** 当前主题对应的窗口底色（新建窗口时用，避免打开时先闪一下别的颜色） */
export function currentWindowBg(): string {
  return THEME_BG[currentTheme] || THEME_BG.dark
}

/**
 * 让窗口的深浅模式跟着软件主题走：系统级菜单/对话框、滚动条等用对应的深浅色。
 * 标题栏由界面顶部自绘（颜色和界面一致，见 App.tsx 的 TitleBar）。
 */
export function applyWindowTheme(theme?: string): void {
  const t = (theme || 'dark') as ThemeMode
  currentTheme = t
  const light = LIGHT_THEMES.includes(t)
  nativeTheme.themeSource = light ? 'light' : 'dark'
  const bg = THEME_BG[t] || THEME_BG.dark
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.setBackgroundColor(bg)
    } catch {
      /* 窗口还在创建时可能还不支持，忽略 */
    }
  }
}
