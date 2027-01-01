import { app, BrowserWindow, clipboard, dialog, Menu, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { backupIfDue, closeDatabase, initDatabase } from './db/database'
import { bookRepo, chapterRepo } from './db/repo'
import { registerIpc } from './ipc'
import { fanqie } from './publish/fanqie'
import { applyWindowTheme, currentWindowBg } from './theme'
import { loadSettings } from './settings'
import { updater } from './updater'
import { writingRunner } from './pipeline/runner'
import { condenseToRange } from './pipeline/chapterWriter'
import { decryptSecret } from './secrets'

const isDev = !app.isPackaged
let mainWindow: BrowserWindow | null = null

// 统一应用名，确保 userData 路径稳定（%APPDATA%/熊喵AI写作）
app.setName('熊喵AI写作')

/** 应用图标：开发态取 resources/icon.ico，打包后取 resourcesPath 下的同名文件 */
function appIconPath(): string {
  const candidates = [
    path.join(process.resourcesPath || '', 'icon.ico'),
    path.join(app.getAppPath(), 'resources', 'icon.ico'),
    path.join(process.cwd(), 'resources', 'icon.ico')
  ]
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p
  }
  return ''
}
/**
 * 右键菜单。Electron 默认没有右键菜单，这里按点击位置给出对应的编辑项：
 * 输入框里可以剪切、粘贴；普通文字只能复制。每一项按当前状态决定是否可用。
 */
function attachContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', async (_event, params) => {
    const editable = params.isEditable
    const hasSelection = params.selectionText.trim().length > 0
    // 新版 Electron 的 readText 是异步的：弹菜单之前先拿到剪贴板内容，再决定「粘贴」是否可用
    const canPaste = editable && (await clipboard.readText()).length > 0
    if (win.isDestroyed()) return
    const template: Electron.MenuItemConstructorOptions[] = []

    if (editable) {
      template.push({ label: '剪切', role: 'cut', enabled: hasSelection })
    }
    template.push({ label: '复制', role: 'copy', enabled: hasSelection })
    if (editable) {
      template.push({ label: '粘贴', role: 'paste', enabled: canPaste })
    }
    template.push({ type: 'separator' })
    template.push({ label: '全选', role: 'selectAll' })

    Menu.buildFromTemplate(template).popup({ window: win })
  })
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1120,
    minHeight: 720,
    show: false,
    title: '熊喵AI写作',
    backgroundColor: currentWindowBg(),
    // 标题栏自绘（见界面顶部那一条 TitleBar）：底色和窗口按钮都跟着主题走
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    ...(appIconPath() ? { icon: appIconPath() } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win.show())
  // 最大化状态变了（双击标题栏、按 Win+↑ 等）：告诉界面换按钮图标
  win.on('maximize', () => {
    if (!win.isDestroyed()) win.webContents.send('app:winMaximized', true)
  })
  win.on('unmaximize', () => {
    if (!win.isDestroyed()) win.webContents.send('app:winMaximized', false)
  })
  attachContextMenu(win)

  // 开发期自检：XM_SMOKE=1 时截图并记录渲染进程报错，然后退出
  if (process.env.XM_SMOKE) {
    win.webContents.on('console-message', (_e, level, message) => {
      if (level >= 2) console.log(`[renderer:${level}] ${message}`)
    })
    win.webContents.on('did-finish-load', () => {
      setTimeout(async () => {
        try {
          // 可选：执行一段渲染进程脚本（仅开发自检用）
          const evalFile = process.env.XM_SMOKE_EVAL_FILE
          const evalCode = evalFile && fs.existsSync(evalFile) ? fs.readFileSync(evalFile, 'utf-8') : process.env.XM_SMOKE_EVAL
          if (evalCode) {
            const result = await win.webContents.executeJavaScript(evalCode, true)
            // 自检脚本返回的文字结果写进日志（仅开发自检用），不必靠截图判断
            if (typeof result === 'string' && result) console.log(`[smoke] result\n${result}\n[smoke] result end`)
            await new Promise((r) => setTimeout(r, Number(process.env.XM_SMOKE_WAIT || 3000)))
          }
          const img = await win.webContents.capturePage()
          const resized = img.resize({ width: 1280 })
          const out = path.join(process.cwd(), 'data', 'smoke.png')
          fs.mkdirSync(path.dirname(out), { recursive: true })
          fs.writeFileSync(out, resized.toPNG())
          console.log('[smoke] screenshot saved', out)
        } catch (err) {
          console.error('[smoke] capture failed', err)
        }
        if (process.env.XM_SMOKE_KEEP) return
        setTimeout(() => app.quit(), 400)
      }, 2000)
    })
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  return win
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    // 开发版用单独的 AppUserModelID：系统里已安装的旧版注册了 com.xiongmao.aiwriter 的快捷方式，
    // 任务栏会把同一个 ID 的窗口并到那个快捷方式上、显示它的旧图标；开发版用另一个 ID 就显示自己的窗口图标（新图标）
    app.setAppUserModelId(isDev ? 'com.xiongmao.aiwriter.dev' : 'com.xiongmao.aiwriter')
    try {
      const recovered = await initDatabase()
      if (recovered) {
        await dialog.showMessageBox({ type: 'info', message: '已从快照恢复书库', detail: `使用的快照：${recovered}\n请核对最近编辑的章节。` })
      }
    } catch (err) {
      dialog.showErrorBox('书库打开失败', err instanceof Error ? err.message : String(err))
      app.quit()
      return
    }
    // 标题栏/窗口边框的深浅跟着上次选的主题走（窗口创建前先设好，打开时不闪）
    try {
      applyWindowTheme(loadSettings().ui?.theme)
    } catch {
      /* 设置读不到就用默认深色 */
    }
    backupIfDue()
    // 启动时自动对齐索引：换了向量模型也不用用户手动重建
    void (async () => {
      try {
        const { ensureAllIndexesFresh } = await import('./memory/retriever')
        const rebuilt = await ensureAllIndexesFresh()
        if (rebuilt.length) {
          console.log('[memory] 已自动重建索引:', rebuilt.map((r) => `${r.title}(${r.reason})`).join('; '))
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
              win.webContents.send('memory:autoRebuilt', rebuilt)
            }
          }
        }
      } catch (err) {
        console.warn('[memory] 启动索引检查失败', err)
      }
    })()
    setInterval(backupIfDue, 30 * 60 * 1000)
    // 启动时核对一遍"已审校"的标记：还有没解决问题的章节一律算待审校（旧版本会留下标错的标记）
    // 并给记忆是空的章节补上记忆（旧版本在模型没答上来时存过空的摘要）
    try {
      for (const book of bookRepo.list()) {
        const fixed = chapterRepo.fixReviewedMarks(book.id)
        if (fixed.length) console.log(`[review] 《${book.title}》有未解决的问题，已改回待审校：第 ${fixed.join('、')} 章`)
      }
    } catch (err) {
      console.warn('[review] 启动时核对待审校标记失败', err)
    }
    // 启动 15 秒后在后台补上空着的记忆（不耽误软件打开）。正在写的那一章不碰：写完时它自己会写入记忆
    setTimeout(() => {
      void (async () => {
        try {
          const { fillMissingSummaries } = await import('./memory/memoryService')
          for (const book of bookRepo.list()) {
            const filled = await fillMissingSummaries(book, { isWriting: (no) => writingRunner.isWritingChapter(book.id, no) })
            if (filled.length) console.log(`[memory] 《${book.title}》已补上记忆：第 ${filled.join('、')} 章`)
          }
        } catch (err) {
          console.warn('[memory] 启动时补写记忆没有完成', err)
        }
      })()
    }, 15000)
    registerIpc()
    // 开发自检：XM_MAIN_SCRIPT 指向一个主进程脚本时，启动后直接运行它，然后退出。
    // 用来在软件内部（能用已保存的模型配置）跑检查，不需要给界面加测试专用的接口
    if (process.env.XM_MAIN_SCRIPT && fs.existsSync(process.env.XM_MAIN_SCRIPT)) {
      // 把写作流程和"压缩篇幅"交给脚本（脚本从接口里拿不到这两个内部函数，实测压缩时要用）
      Object.assign(globalThis, { __xmWritingRunner: writingRunner, __xmCondenseToRange: condenseToRange, __xmDecryptSecret: decryptSecret })
      void (async () => {
        try {
          await import(pathToFileURL(path.resolve(process.env.XM_MAIN_SCRIPT!)).href)
        } catch (err) {
          console.error('[main-script] failed', err)
        } finally {
          // XM_MAIN_SCRIPT_WAIT=1：脚本导出了一个 done 函数时，等它返回的承诺完成之后再退出。
          // 用来跑耗时较长的实测（写一章要十几分钟），脚本启动任务后不会马上结束
          const done = process.env.XM_MAIN_SCRIPT_WAIT ? (globalThis as { __xmMainScriptDone?: Promise<void> }).__xmMainScriptDone : undefined
          void (done || Promise.resolve()).finally(() => setTimeout(() => app.quit(), 500))
        }
      })()
      return
    }
    mainWindow = createWindow()
    // 启动 8 秒后静默检查更新（不打扰用户，有新版才提示）
    updater.scheduleAutoCheck(8000)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow()
      }
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  let quitWithoutSaving = false
  let quitPromptOpen = false
  app.on('before-quit', (event) => {
    if (quitWithoutSaving) {
      closeDatabase(true)
      return
    }
    if (closeDatabase()) return

    // 数据库写盘失败时先阻止退出，让用户有机会修复磁盘空间/权限后重试保存。
    event.preventDefault()
    if (quitPromptOpen) return
    quitPromptOpen = true
    void (async () => {
      try {
        while (true) {
          const { response } = await dialog.showMessageBox({
            type: 'warning',
            buttons: ['重试保存', '仍然退出'],
            defaultId: 0,
            cancelId: 0,
            message: '书库尚有内容未能保存',
            detail: '请检查数据目录是否可写、磁盘空间是否充足。可以重试保存，也可以选择仍然退出并放弃尚未落盘的修改。'
          })
          if (response === 1) {
            quitWithoutSaving = true
            app.quit()
            return
          }
          if (closeDatabase()) {
            app.quit()
            return
          }
        }
      } finally {
        quitPromptOpen = false
      }
    })()
  })
}
