/**
 * IPC 注册中心：渲染进程通过 window.api 调用。
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  BibleKind,
  Book,
  BookCreateInput,
  Chapter,
  ConceptOption,
  ConceptRequest,
  ConsistencyIssue,
  MemoryOverview,
  PipelineEvent
} from '@shared/types'
import { writingPercent } from '../../shared/progress'
import {
  bibleRepo,
  bookRepo,
  captureRepo,
  chapterRepo,
  deaiRepo,
  countWords,
  embeddingRepo,
  foreshadowRepo,
  outlineRepo,
  providerRepo,
  publishRepo,
  reviewIssueRepo,
  volumeSummaryRepo,
  memoryRepo
} from '../db/repo'
import { getDataDir, getDbFilePath, persistNow } from '../db/database'
import {
  changeDataDir,
  dataDirSize,
  defaultDataDir,
  getDataDir as getResolvedDataDir,
  isCustomDataDir,
  listDrives,
  resetDataDir
} from '../dataLocation'
import { loadSettings, saveSettings } from '../settings'
import { applyWindowTheme } from '../theme'
import { chat, embedDetailed, listModels, normalizeBaseUrl } from '../llm/client'
import {
  generateBible,
  generateChapterOutlines,
  generateConcepts,
  generateShortStructure,
  generateVolumeOutline
} from '../pipeline/bookForge'
import { writeChapter, rewriteChapter } from '../pipeline/chapterWriter'
import { writingRunner } from '../pipeline/runner'
import { runTask, taskCenter } from '../tasks'
import { updater } from '../updater'
import { loadCachedHeat, readGenreHeat } from '../genreHeat'
import { buildChapterContext } from '../memory/context'
import { ensureAllIndexesFresh, rebuildBookIndex, retrieve } from '../memory/retriever'
import {
  checkConsistency,
  checkEnding,
  deAiRewrite,
  ensureChapterEnding,
  extractStyle,
  fixChapter,
  issuesToFix,
  persistDigest,
  reviewNoteChapterNo,
  reviewOneChapter,
  summarizeChapter
} from '../memory/memoryService'
import { exportBook } from '../exporter'
import { adoptGeneratedCover, generateAiCover, importCover, readCoverAsDataUrl } from '../cover/coverImage'
import { activateProvider, createProvider, listProviders, removeProvider, updateProvider } from '../providers'
import { fanqie } from '../publish/fanqie'
import {
  FANQIE_TAG_SNAPSHOT,
  TAG_GROUP_LABELS,
  TAG_LIMITS,
  normalizeTagPick,
  suggestFanqieTags,
  tagVocabulary
} from '../publish/tags'
import type { RawCapture } from '../publish/fanqie'
import {
  listSpeechProviders,
  removeSpeechProvider,
  saveSpeechProvider,
  setActiveSpeech,
  speechVoices,
  synthesizeActive,
  testSpeech
} from '../speech/speechStore'
import type { SpeechProviderKind } from '../speech/speechService'

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

function handle(channel: string, fn: (...args: never[]) => unknown): void {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return await (fn as (...a: unknown[]) => unknown)(...args)
    } catch (err) {
      console.error(`[ipc] ${channel} 失败：`, err)
      throw new Error((err as Error)?.message || String(err))
    }
  })
}

let ipcBound = false

export function registerIpc(): void {
  if (ipcBound) return
  ipcBound = true

  /* ---------------- app ---------------- */
  /**
   * 题材热度：读番茄公开排行榜，看每种题材现在有多少人在读。
   * 一天以内读过就直接用上次的结果（refresh = true 时重新读）。读全部榜单要两三分钟，所以走任务中心
   */
  handle('app:genreHeat', async (refresh) => {
    const cached = loadCachedHeat()
    if (cached && refresh !== true) return cached
    return runTask(
      { kind: 'genreHeat', title: '读取番茄题材热度', total: 38 },
      async (task) => {
        taskCenter.update(task.id, { phase: 'reading', message: '正在打开番茄排行榜…' })
        return {
          result: await readGenreHeat((done, total) => taskCenter.update(task.id, { progress: Math.round((done / total) * 100), message: `正在读取题材榜单（${done}/${total}）` })),
          message: '题材热度已更新'
        }
      }
    )
  })

  handle('app:info', () => {
    const archLabel =
      process.arch === 'x64'
        ? '64 位 (x64)'
        : process.arch === 'arm64'
          ? 'ARM64'
          : process.arch === 'ia32'
            ? '32 位 (x86)'
            : process.arch
    const osLabel =
      process.platform === 'win32'
        ? (os.version?.().match(/Windows\s+\d+/i)?.[0] || 'Windows')
        : process.platform === 'darwin'
          ? 'macOS'
          : 'Linux'
    return {
      version: app.getVersion(),
      dataDir: getResolvedDataDir(),
      dbPath: getDbFilePath(),
      customDataDir: isCustomDataDir(),
      defaultDataDir: defaultDataDir(),
      platform: process.platform,
      arch: process.arch,
      platformLabel: `${osLabel} · ${archLabel}`,
      electron: process.versions.electron || ''
    }
  })
  handle('app:openDataDir', async () => {
    await shell.openPath(getDataDir())
  })
  /**
   * 更改数据目录的位置。
   * 弹出文件夹选择框；moveData 为 true 时把现有书库一起复制过去（核对无误后才切换，原数据保留）。
   * 更改后需要重启软件才生效。
   */
  handle('app:changeDataDir', async (moveData) => {
    const picked = await dialog.showOpenDialog({
      title: moveData ? '选择新的数据目录（现有数据会一起移动过去）' : '选择新的数据目录（请选择一个空文件夹）',
      defaultPath: getDataDir(),
      properties: ['openDirectory', 'createDirectory']
    })
    if (picked.canceled || !picked.filePaths.length) return null
    const result = changeDataDir(picked.filePaths[0], moveData === true)
    return { ...result, custom: true }
  })
  /** 恢复默认的数据目录位置（不移动、不删除任何数据） */
  handle('app:resetDataDir', async () => {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      buttons: ['恢复默认', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: '恢复到默认的数据目录？',
      detail: `软件将改用默认位置的数据目录：\n${defaultDataDir()}\n\n现在这个目录里的数据不会被删除，重启软件后生效。`
    })
    if (response !== 0) return null
    return { ...resetDataDir(), custom: false }
  })
  /** 这台电脑上的各个盘和剩余空间（用来提示某个位置放不放得下书库） */
  handle('app:listDrives', () => listDrives())
  /** 书库目前占用的空间 */
  handle('app:dataDirSize', () => dataDirSize())
  /** 打开文件夹选择框，只返回选中的路径（不移动任何东西）。用户取消时返回 null */
  handle('app:pickFolder', async (defaultPath?: string) => {
    const picked = await dialog.showOpenDialog({
      title: '选择书库的位置',
      defaultPath: defaultPath || getDataDir(),
      properties: ['openDirectory', 'createDirectory']
    })
    if (picked.canceled || !picked.filePaths.length) return null
    return picked.filePaths[0]
  })
  /** 把书库移到指定的文件夹：书库一起复制过去，核对无误后才切换，原来的数据保留。重启后生效 */
  handle('app:moveDataDirTo', (target: string) => ({ ...changeDataDir(String(target), true), custom: true }))
  /** 打开 Windows 的语音设置页（添加更多语音用）。只打开这一个系统页面 */
  handle('app:openSpeechSettings', () => shell.openExternal('ms-settings:regionlanguage'))
  handle('app:openPath', async (p) => {
    const target = String(p)
    if (fs.existsSync(target)) await shell.openPath(target)
  })
  /** 自绘标题栏上的窗口按钮：最小化 / 最大化或还原 / 关闭 */
  const windowOf = (): BrowserWindow | null => BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null
  handle('app:winMinimize', () => {
    windowOf()?.minimize()
  })
  handle('app:winToggleMaximize', () => {
    const win = windowOf()
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  handle('app:winClose', () => {
    windowOf()?.close()
  })
  handle('app:winIsMaximized', () => !!windowOf()?.isMaximized())

  /* ---------------- settings ---------------- */
  handle('settings:get', () => loadSettings())
  handle('settings:save', (patch) => {
    const saved = saveSettings(patch as never)
    // 主题改了：窗口标题栏/边框和底色跟着换，不用重启
    if ((patch as { ui?: { theme?: string } } | undefined)?.ui?.theme) applyWindowTheme(saved.ui.theme)
    return saved
  })
  handle('settings:models', async (override) => {
    const base = loadSettings().model
    const model = override ? { ...base, ...(override as object) } : base
    return runTask(
      { kind: 'models', title: '拉取模型列表' },
      async (task) => {
        taskCenter.update(task.id, { phase: 'request', message: '正在请求供应商…' })
        const list = await listModels(model)
        // 拉取成功后存进供应商记录：下次打开表单直接可选用，不用重新拉取。
        // 未保存过的新表单没有记录，界面会在保存时带上列表（通过 fetchedModels 字段），
        // 所以只在明确传了 providerId（编辑已保存的供应商）时才写库；
        // 以前这里没传就写到当前启用的供应商，会把正在用的供应商的模型分工改成新表单里的
        // 每个模型的能力（思考档、最大输出）也一起存下，请求时照它用
        const providerId = (override as { providerId?: string } | undefined)?.providerId
        if (providerId && providerRepo.get(providerId)) {
          try {
            providerRepo.update(providerId, {
              fetchedModels: list.slice(0, 500).map((m) => m.id),
              models: { ...model.models, modelAbilities: list.slice(0, 500) }
            })
          } catch (err) {
            console.warn('[ipc] 保存模型列表失败', err)
          }
        }
        return { result: list, message: `拿到 ${list.length} 个模型` }
      }
    )
  })
  /* ---------------- 朗读语音（在线真人发音） ---------------- */
  /** 已配置的语音服务和当前启用的是哪一家 */
  handle('speech:list', () => listSpeechProviders())
  /** 某家服务可选的音色 */
  handle('speech:voices', (kind: string) => speechVoices(kind as never))
  /** 保存一家服务的配置。密钥留空表示沿用已保存的 */
  handle('speech:save', (input) => saveSpeechProvider(input as never))
  handle('speech:remove', (kind: string) => removeSpeechProvider(kind as never))
  /** 选择用哪一家：留空表示用 Windows 自带的语音 */
  handle('speech:setActive', (kind: string) => setActiveSpeech(kind as never))
  /** 试听：返回一段音频（mp3），界面直接播放 */
  handle('speech:test', async (input: { kind: string; apiKey?: string; apiKey2?: string; appId?: string; baseUrl?: string; voice?: string }) =>
    testSpeech(input.kind as SpeechProviderKind, input)
  )
  /** 朗读面板逐句调用：把一句话合成为音频 */
  handle('speech:synthesize', async (text: string, rate: number, volume: number) => {
    const audio = await synthesizeActive(text, rate, volume)
    return { audio: Buffer.from(audio.data).toString('base64'), mimeType: audio.mimeType }
  })

  handle('settings:test', async (override) => {
    const base = loadSettings().model
    const model = { ...base, ...((override as object) || {}) }
    const started = Date.now()
    if (!normalizeBaseUrl(model.baseUrl)) return { ok: false, message: '请填写 API 地址：选择供应商预设，或填写自定义服务地址' }
    if (!model.apiKey) return { ok: false, message: '请填写 API Key' }
    taskCenter.clearFinished('test', 'settings')
    const task = taskCenter.start({ kind: 'test', title: '测试模型连接', refId: 'settings' })
    try {
      taskCenter.update(task.id, { phase: 'models', message: '正在拉取模型列表…' })
      const models = await listModels(model)
      taskCenter.update(task.id, { phase: 'chat', message: '正在发送测试请求…' })
      const res = await chat(model, [{ role: 'user', content: '请只回复两个字：可用' }], {
        model: model.models.default,
        // 会先思考的模型（如 deepseek-v4-1-flash）连"回复两个字"也要先思考几十上百个字，
        // 以前只给 32，思考还没结束额度就用完了，测试结果时好时坏。512 够它想完再回答
        temperature: 0,
        retries: 1,
        timeoutMs: 40000
      })
      const payload = {
        ok: true,
        message: `连接成功，模型回复：${res.content.slice(0, 20)}`,
        models,
        latencyMs: Date.now() - started
      }
      taskCenter.done(task.id, payload, `连接成功（${payload.latencyMs}ms）`)
      return payload
    } catch (err) {
      const msg = `连接失败：${(err as Error).message}`
      taskCenter.fail(task.id, (err as Error).message)
      return { ok: false, message: msg }
    }
  })

  /** 测试向量模型：明确告诉用户是走远程还是回退本地 */
  handle('settings:testEmbedding', async (override) => {
    const base = loadSettings().model
    const model = { ...base, ...((override as object) || {}) }
    if (!model.models?.embedding) {
      return { ok: false, mode: 'local', message: '未填写向量模型名，当前使用本地哈希向量（中文召回较弱）' }
    }
    const started = Date.now()
    const r = await embedDetailed(model, ['测试文本：陈砚在雨夜捡到一把银钥匙'])
    if (!r.vecs || !r.vecs[0]) {
      return {
        ok: false,
        mode: 'local',
        message: `向量服务不可用：${r.error}。已自动回退到本地哈希向量`,
        latencyMs: Date.now() - started
      }
    }
    const dim = r.vecs[0].length
    return {
      ok: true,
      mode: 'remote',
      dim,
      message: `向量模型可用（维度 ${dim}），检索会走语义向量`,
      latencyMs: Date.now() - started
    }
  })

  /* ---------------- 供应商配置 ---------------- */
  /** 配置变更后延迟检查索引（避免每次切换都立刻重建） */
  let indexCheckTimer: NodeJS.Timeout | null = null
  const scheduleIndexCheck = (): void => {
    if (indexCheckTimer) clearTimeout(indexCheckTimer)
    indexCheckTimer = setTimeout(() => {
      indexCheckTimer = null
      void (async () => {
        try {
          const rebuilt = await ensureAllIndexesFresh()
          if (rebuilt.length) {
            broadcast('memory:autoRebuilt', rebuilt)
            console.log('[memory] 配置变更后自动重建索引:', rebuilt.length)
          }
        } catch (err) {
          console.warn('[memory] 配置变更索引检查失败', err)
        }
      })()
    }, 1500)
  }
  handle('providers:list', () => listProviders())
  handle('providers:create', (input, activate) => {
    const settings = createProvider(input as never, activate !== false)
    scheduleIndexCheck()
    return { providers: listProviders(), settings }
  })
  handle('providers:update', (id, patch) => {
    const settings = updateProvider(String(id), patch as never)
    scheduleIndexCheck()
    return { providers: listProviders(), settings }
  })
  handle('providers:remove', (id) => {
    const settings = removeProvider(String(id))
    return { providers: listProviders(), settings }
  })
  handle('providers:activate', (id) => {
    const settings = activateProvider(String(id))
    scheduleIndexCheck()
    return { providers: listProviders(), settings }
  })

  /* ---------------- books ---------------- */
  handle('books:list', () => bookRepo.list())
  handle('books:get', (id) => bookRepo.get(String(id)))
  handle('books:concept', async (req) => {
    const request = req as ConceptRequest
    return runTask(
      { kind: 'concept', title: '生成选题方案' },
      async (task) => {
        taskCenter.update(task.id, { phase: 'planning', message: '正在构思选题与书名…' })
        const options = await generateConcepts(request)
        return { result: options, message: `生成 ${options.length} 个方案` }
      }
    )
  })

/**
 * 规范化 concept：所有字段给默认值。
 * 模型/外部输入可能缺 sellingPoints 等字段，直接入库会让界面 .join() 抛错导致白屏。
 */
function normalizeConceptInput(raw: unknown): ConceptOption {
  const c = (raw || {}) as Partial<ConceptOption>
  return {
    title: String(c.title || '未命名作品'),
    synopsis: String(c.synopsis || ''),
    tags: Array.isArray(c.tags) ? c.tags.map(String) : [],
    genre: String(c.genre || ''),
    hook: String(c.hook || ''),
    protagonist: String(c.protagonist || ''),
    goldenFinger: String(c.goldenFinger || ''),
    sellingPoints: Array.isArray(c.sellingPoints) ? c.sellingPoints.map(String) : [],
    openingScene: String(c.openingScene || ''),
    mainline: c.mainline ? String(c.mainline) : undefined,
    structure: c.structure ? String(c.structure) : undefined
  }
}

/** 把界面传来的数字限制在合理范围内。
 *  不是数字、0 或负数（输入框被清空）时取默认值；正数超出范围时拉回到最近的边界，
 *  因为用户想要"很长"或"很短"，不应被改回默认长度。 */
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 长篇的目标章节数与单章字数的合理范围 */
const NOVEL_TARGET_CHAPTERS = { min: 10, max: 20000, fallback: 500 }
const NOVEL_WORDS_PER_CHAPTER = { min: 500, max: 20000, fallback: 2000 }
const SHORT_WORDS = { min: 1000, max: 30000, fallback: 5000 }

  handle('books:create', async (input) => {
    const data = input as BookCreateInput
    const workType = data.workType === 'short' ? 'short' : 'novel'
    const concept = normalizeConceptInput(data.concept)
    const book = bookRepo.create({
      title: concept.title,
      synopsis: concept.synopsis,
      tags: concept.tags,
      genre: concept.genre,
      concept,
      workType,
      targetChapters: workType === 'short' ? 1 : clampNumber(data.targetChapters, NOVEL_TARGET_CHAPTERS.fallback, NOVEL_TARGET_CHAPTERS.min, NOVEL_TARGET_CHAPTERS.max),
      wordsPerChapter:
        workType === 'short'
          ? clampNumber(data.wordsPerChapter, SHORT_WORDS.fallback, SHORT_WORDS.min, SHORT_WORDS.max)
          : clampNumber(data.wordsPerChapter, NOVEL_WORDS_PER_CHAPTER.fallback, NOVEL_WORDS_PER_CHAPTER.min, NOVEL_WORDS_PER_CHAPTER.max),
      styleProfile: data.styleProfile || null,
      status: 'planning'
    })
    broadcast('pipeline:event', {
      type: 'log',
      bookId: book.id,
      message: workType === 'short' ? `已创建短故事《${book.title}》，开始建人物与设定` : `已创建《${book.title}》，开始搭建设定库`,
      progress: { current: 1, total: 4 }
    } satisfies PipelineEvent)
    let warning = ''
    try {
      const count = await generateBible(book.id)
      broadcast('pipeline:event', {
        type: 'log',
        bookId: book.id,
        message: workType === 'short' ? `人物与设定完成：${count} 条` : `设定库完成：${count} 条`,
        progress: { current: 2, total: 4 }
      } satisfies PipelineEvent)

      if (workType === 'short') {
        await generateShortStructure(book.id)
        broadcast('pipeline:event', {
          type: 'log',
          bookId: book.id,
          message: '故事结构完成（7 拍）',
          progress: { current: 3, total: 4 }
        } satisfies PipelineEvent)
      } else {
        await generateVolumeOutline(book.id)
        broadcast('pipeline:event', {
          type: 'log',
          bookId: book.id,
          message: '分卷大纲完成',
          progress: { current: 3, total: 4 }
        } satisfies PipelineEvent)
        await generateChapterOutlines(book.id, 1, 5).catch(() => undefined)
      }
      bookRepo.update(book.id, { status: 'writing' })
    } catch (err) {
      warning = `${
        workType === 'short' ? '结构/设定' : '大纲/设定'
      }生成中断：${(err as Error).message}。可在作品页重试。`
    }
    const final = bookRepo.get(book.id)!
    broadcast('pipeline:event', {
      type: warning ? 'error' : 'done',
      bookId: book.id,
      // 设定或大纲没搭完时如实说明，不要报"初始化完成"
      message: warning ? `作品已创建，但${warning}` : '初始化完成',
      progress: { current: 4, total: 4 }
    } satisfies PipelineEvent)
    return { book: final, warning }
  })

  handle('books:createBlank', async (input) => {
    const data = input as {
      title: string
      workType?: 'novel' | 'short'
      genre?: string
      synopsis?: string
      tags?: string[]
      targetChapters?: number
      wordsPerChapter?: number
    }
    const workType = data.workType === 'short' ? 'short' : 'novel'
    const book = bookRepo.create({
      title: data.title,
      genre: data.genre || (workType === 'short' ? '情感' : '都市'),
      synopsis: data.synopsis || '',
      tags: data.tags || [],
      workType,
      targetChapters: workType === 'short' ? 1 : clampNumber(data.targetChapters, NOVEL_TARGET_CHAPTERS.fallback, NOVEL_TARGET_CHAPTERS.min, NOVEL_TARGET_CHAPTERS.max),
      wordsPerChapter:
        workType === 'short'
          ? clampNumber(data.wordsPerChapter, SHORT_WORDS.fallback, SHORT_WORDS.min, SHORT_WORDS.max)
          : clampNumber(data.wordsPerChapter, NOVEL_WORDS_PER_CHAPTER.fallback, NOVEL_WORDS_PER_CHAPTER.min, NOVEL_WORDS_PER_CHAPTER.max),
      status: 'writing'
    })
    return bookRepo.get(book.id)
  })

  handle('books:update', (id, patch) => {
    const p = { ...(patch as Partial<Book>) }
    // 用户在编辑框里清空或填了不合理数字时，保留原来的值，不把 0 或负数写进书库
    const current = bookRepo.get(String(id))
    if (!current) throw new Error('书籍不存在')
    if (p.targetChapters !== undefined) {
      const n = clampNumber(p.targetChapters, current.targetChapters, NOVEL_TARGET_CHAPTERS.min, NOVEL_TARGET_CHAPTERS.max)
      p.targetChapters = current.workType === 'short' ? 1 : n
    }
    if (p.wordsPerChapter !== undefined) {
      p.wordsPerChapter =
        current.workType === 'short'
          ? clampNumber(p.wordsPerChapter, current.wordsPerChapter, SHORT_WORDS.min, SHORT_WORDS.max)
          : clampNumber(p.wordsPerChapter, current.wordsPerChapter, NOVEL_WORDS_PER_CHAPTER.min, NOVEL_WORDS_PER_CHAPTER.max)
    }
    // 这两项由软件维护，不允许通过编辑接口改写
    delete p.id
    delete p.workType
    delete p.createdAt
    bookRepo.update(String(id), p)
    return bookRepo.get(String(id))
  })
  handle('books:remove', (id) => bookRepo.remove(String(id)))
  handle('books:generateBible', (id) => {
    const bookId = String(id)
    return runTask(
      { kind: 'bible', title: '生成设定库', bookId, refId: bookId },
      async (task) => {
        taskCenter.update(task.id, { phase: 'bible', message: '正在搭建世界观与人物…' })
        const count = await generateBible(bookId)
        return { result: count, message: `完成 ${count} 条设定` }
      }
    )
  })
  handle('books:generateVolumes', (id) => {
    const bookId = String(id)
    return runTask(
      { kind: 'volumes', title: '生成分卷大纲', bookId, refId: bookId },
      async (task) => {
        taskCenter.update(task.id, { phase: 'outline', message: '正在拆分卷与核心矛盾…' })
        const nodes = await generateVolumeOutline(bookId)
        return { result: nodes, message: `完成 ${Array.isArray(nodes) ? nodes.length : 0} 卷` }
      }
    )
  })
  handle('books:generateStructure', (id) => {
    const bookId = String(id)
    return runTask(
      { kind: 'structure', title: '生成短故事结构', bookId, refId: bookId },
      async (task) => {
        taskCenter.update(task.id, { phase: 'structure', message: '正在编排 7 拍…' })
        const node = await generateShortStructure(bookId)
        return { result: node, message: '7 拍结构完成' }
      }
    )
  })

  /* ---------------- chapters ---------------- */
  handle('chapters:list', (bookId, withContent) => chapterRepo.list(String(bookId), withContent === true))
  handle('chapters:get', (id) => chapterRepo.get(String(id)))
  handle('chapters:save', (id, patch) => {
    const p = patch as Partial<Chapter>
    const chapter = chapterRepo.get(String(id))
    if (!chapter) throw new Error('章节不存在，无法保存')
    // AI 正在生成这一章：此时保存的内容会在生成完成时被覆盖，直接拒绝并说明原因
    if (p.content !== undefined && writingRunner.isWritingChapter(chapter.bookId, chapter.chapterNo)) {
      throw new Error('AI 正在写这一章，现在保存会被覆盖。请等它写完再修改，或先停止写作')
    }
    if (p.content !== undefined && p.status === undefined) {
      p.status = chapter.status === 'published' || chapter.status === 'reviewed' ? chapter.status : 'drafted'
    }
    chapterRepo.update(String(id), p)
    bookRepo.touch(chapter.bookId)
    return chapterRepo.get(String(id))
  })
  handle('chapters:remove', (id) => {
    const chapterId = String(id)
    const chapter = chapterRepo.get(chapterId)
    if (chapter) {
      // 正文删了，摘要向量也要删，否则长程检索会命中已删除的章节
      embeddingRepo.deleteByRef(chapter.bookId, 'summary', chapterId)
      // 这一章的原稿备份也一并删掉，避免以后新建同名章节时回滚出旧内容
      deaiRepo.removeBackup(chapterId)
      bookRepo.touch(chapter.bookId)
    }
    chapterRepo.remove(chapterId)
  })

  handle('chapters:write', async (bookId, chapterNo) => {
    const id = String(bookId)
    const no = chapterNo ? Number(chapterNo) : undefined
    return runTask(
      { kind: 'chapters', title: no ? `写第${no}章` : '写下一章', bookId: id, refId: id, total: 1 },
      async (task) => {
        const syncProgress = (): void => {
          const status = writingRunner.getStatus()
          if (!status.running || status.bookId !== id) return
          taskCenter.update(task.id, {
            progress: writingPercent(status, status.streamedChars || 0, status.wordsPerChapter || 2200),
            phase: status.phase,
            message: status.message || status.phase,
            detail: `${status.done}/${status.total}`
          })
        }
        writingRunner.on('event', syncProgress)
        try {
          const res = await writingRunner.writeOne(id, no)
          return {
            result: res,
            message: `第${res.chapter.chapterNo}章完成（${res.chapter.wordCount}字）`
          }
        } finally {
          writingRunner.off('event', syncProgress)
        }
      }
    )
  })

  handle('chapters:rewrite', async (bookId, chapterNo) => {
    const id = String(bookId)
    const no = Number(chapterNo)
    return runTask(
      { kind: 'rewrite', title: `重写第${no}章`, bookId: id, refId: id, total: 1 },
      async (task) => {
        taskCenter.update(task.id, { phase: 'writing', message: '正在重新生成正文…' })
        const chapter = await writingRunner.rewrite(id, no)
        // 重写后正文是新的，清掉去AI味标记，让它可以重新进入批量范围
        deaiRepo.unmark(chapter.id)
        return { result: { chapter, issues: [] }, message: `重写完成（${chapter.wordCount}字）` }
      }
    )
  })

  handle('chapters:generateOutlines', (bookId, from, count) => {
    const id = String(bookId)
    const start = Number(from)
    const total = Number(count)
    return runTask(
      { kind: 'outlines', title: `生成 ${total} 章细纲`, bookId: id, refId: id, total },
      async (task) => {
        taskCenter.update(task.id, { phase: 'outline', message: `正在写第 ${start} 章起的细纲…` })
        const nodes = await generateChapterOutlines(id, start, total)
        return { result: nodes, message: `完成 ${nodes.length} 章细纲` }
      }
    )
  })

  /**
   * 去 AI 味（单章）。
   * 只返回改写预览，不写库；任务状态在主进程，切页后仍能看到进度与结果。
   */
  handle('chapters:deAi', async (id, hint) => {
    const chapter = chapterRepo.get(String(id))
    if (!chapter) throw new Error('章节不存在')
    const book = bookRepo.get(chapter.bookId)
    if (!book) throw new Error('书籍不存在')
    const workType: 'novel' | 'short' = book.workType === 'short' ? 'short' : 'novel'
    const before = chapter.content
    if (!before.trim()) throw new Error('本章还没有正文')

    const running = taskCenter.findRunning('deai', chapter.id)
    if (running) throw new Error('这一章正在去AI味，请等它完成')
    taskCenter.clearFinished('deai', chapter.id)

    return runTask(
      {
        kind: 'deai',
        title: `去AI味 · 第${chapter.chapterNo}章`,
        bookId: book.id,
        refId: chapter.id,
        total: before.length
      },
      async (task) => {
        taskCenter.update(task.id, { phase: 'writing', message: '正在改写，保持情节不变…' })
        const result = await deAiRewrite(before, workType, hint ? String(hint) : undefined, (p) => {
          const pct = Math.min(99, Math.round((p.chars / p.expected) * 100))
          taskCenter.update(task.id, {
            progress: pct,
            detail: `${p.chars}/${p.expected} 字`,
            message: p.preview || '正在改写…'
          })
        })
        const payload = {
          text: result.text,
          changed: result.changed,
          beforeLength: before.length,
          afterLength: result.text.length,
          chapterId: chapter.id,
          chapterNo: chapter.chapterNo
        }
        return {
          result: payload,
          message: result.changed ? '改写完成，待你确认' : '模型返回内容异常，已保留原文供对比'
        }
      }
    )
  })

  /** 查询本书还有多少章没去AI味 */
  handle('chapters:deAiPending', (bookId) => {
    const id = String(bookId)
    // 用 withContent=true 才能判断「有正文」，否则 content 为空会被算成 0
    const all = chapterRepo
      .list(id, true)
      .filter((c) => c.content.trim() && c.status !== 'planned')
    const pending = all.filter((c) => (c.deaiDoneAt || 0) === 0)
    return {
      pending: pending.length,
      done: all.length - pending.length,
      total: all.length,
      chapters: pending.slice(0, 200).map((c) => ({ id: c.id, chapterNo: c.chapterNo, title: c.title }))
    }
  })

  /**
   * 采纳某章的去AI味结果：写库、备份原稿、打标记、重建记忆。
   */
  handle('chapters:deAiAdopt', async (chapterId, text) => {
    const id = String(chapterId)
    const chapter = chapterRepo.get(id)
    if (!chapter) throw new Error('章节不存在')
    const next = String(text || '')
    if (!next.trim()) throw new Error('改写内容为空')
    // 先备份原稿，再覆盖
    deaiRepo.backup({
      bookId: chapter.bookId,
      chapterId: id,
      chapterNo: chapter.chapterNo,
      content: chapter.content
    })
    chapterRepo.upsert({
      bookId: chapter.bookId,
      chapterNo: chapter.chapterNo,
      volumeNo: chapter.volumeNo,
      title: chapter.title,
      content: next,
      status: chapter.status === 'published' ? 'published' : 'drafted'
    })
    deaiRepo.mark(chapter.bookId, id)
    const book = bookRepo.get(chapter.bookId)
    if (book) {
      try {
        const digest = await summarizeChapter(chapter.chapterNo, chapter.title, next, [], chapter.bookId)
        await persistDigest(book, id, chapter.chapterNo, digest)
      } catch (err) {
        console.warn('[ipc] 去AI味后重建记忆失败', err)
      }
      bookRepo.touch(book.id)
    }
    return { chapter: chapterRepo.get(id), hasBackup: true }
  })

  /** 回滚：恢复去AI味之前的原稿，并清除标记 */
  handle('chapters:deAiRollback', async (chapterId) => {
    const id = String(chapterId)
    const chapter = chapterRepo.get(id)
    if (!chapter) throw new Error('章节不存在')
    const backup = deaiRepo.getBackup(id)
    if (!backup) throw new Error('这一章没有可回滚的原稿')
    chapterRepo.upsert({
      bookId: chapter.bookId,
      chapterNo: chapter.chapterNo,
      volumeNo: chapter.volumeNo,
      title: chapter.title,
      content: backup.content,
      status: chapter.status === 'published' ? 'published' : 'drafted'
    })
    deaiRepo.unmark(id)
    const book = bookRepo.get(chapter.bookId)
    if (book) {
      try {
        const digest = await summarizeChapter(chapter.chapterNo, chapter.title, backup.content, [], chapter.bookId)
        await persistDigest(book, id, chapter.chapterNo, digest)
      } catch (err) {
        console.warn('[ipc] 回滚后重建记忆失败', err)
      }
      bookRepo.touch(book.id)
    }
    return { chapter: chapterRepo.get(id), restoredAt: backup.createdAt }
  })

  /**
   * 批量去AI味。
   * 默认只处理「没做过」的章节，所以今天 20 章、明天新增 10 章，只会跑新的 10 章。
   * force=true 时才会连做过的章节一起重跑。
   */
  handle('chapters:deAiBatch', async (bookId, opts) => {
    const id = String(bookId)
    const book = bookRepo.get(id)
    if (!book) throw new Error('书籍不存在')
    const options = (opts as { force?: boolean; limit?: number; chapterIds?: string[] }) || {}
    const force = options.force === true
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 999))

    const selected = options.chapterIds ? new Set(options.chapterIds) : null
    if (selected && selected.size > 500) throw new Error('单次最多处理 500 章，请减少选择')
    let targets = force
      ? chapterRepo
          .list(id, true)
          .filter((c) => c.content.trim() && c.status !== 'planned')
          .map((c) => ({ id: c.id, chapterNo: c.chapterNo, title: c.title }))
      : deaiRepo.pendingChapters(id)
    if (selected) targets = targets.filter((c) => selected.has(c.id))
    targets = targets.slice(0, limit)
    if (!targets.length) {
      return { processed: 0, failed: 0, skipped: 0, message: '没有需要处理的章节（都已去过AI味）' }
    }

    return runTask(
      {
        kind: 'deai',
        title: force ? `批量去AI味（含重跑）${targets.length} 章` : `批量去AI味 ${targets.length} 章`,
        bookId: id,
        refId: id,
        total: targets.length
      },
      async (task) => {
        let processed = 0
        let failed = 0
        const errors: { chapterNo: number; error: string }[] = []

        for (let i = 0; i < targets.length; i++) {
          // 用户在任务栏点了取消：立刻停下，不再改写后面的章节
          if (taskCenter.get(task.id)?.status === 'cancelled') break
          const target = targets[i]
          const chapter = chapterRepo.get(target.id)
          if (!chapter || !chapter.content.trim()) {
            failed++
            continue
          }
          taskCenter.update(task.id, {
            phase: 'batch',
            progress: Math.round((i / targets.length) * 100),
            detail: `${i + 1}/${targets.length}`,
            message: `正在处理第 ${target.chapterNo} 章（${target.title}）`
          })

          try {
            const result = await deAiRewrite(chapter.content, book.workType === 'short' ? 'short' : 'novel')
            if (!result.changed || !result.text.trim()) {
              throw new Error('改写结果异常，保留原文')
            }
            deaiRepo.backup({
              bookId: book.id,
              chapterId: chapter.id,
              chapterNo: chapter.chapterNo,
              content: chapter.content
            })
            chapterRepo.upsert({
              bookId: book.id,
              chapterNo: chapter.chapterNo,
              volumeNo: chapter.volumeNo,
              title: chapter.title,
              content: result.text,
              status: chapter.status === 'published' ? 'published' : 'drafted'
            })
            deaiRepo.mark(book.id, chapter.id)
            processed++
            // 正文变了，摘要、检索词和人物状态要按新正文重建，否则后续写作用的是旧正文的记忆
            try {
              const digest = await summarizeChapter(chapter.chapterNo, chapter.title, result.text, [], chapter.bookId)
              await persistDigest(book, chapter.id, chapter.chapterNo, digest)
            } catch (memErr) {
              console.warn('[ipc] 批量去AI味后重建记忆失败', chapter.chapterNo, memErr)
            }
          } catch (err) {
            failed++
            errors.push({ chapterNo: target.chapterNo, error: (err as Error).message })
          }

          // 每章之间稍作停顿，避免把接口打爆
          await new Promise((r) => setTimeout(r, 600))
        }

        const cancelled = taskCenter.get(task.id)?.status === 'cancelled'
        bookRepo.touch(book.id)
        return {
          result: { processed, failed, skipped: cancelled ? targets.length - processed - failed : 0, errors, cancelled },
          message: cancelled
            ? `已取消：完成 ${processed} 章${failed ? `，失败 ${failed} 章` : ''}`
            : `完成 ${processed} 章${failed ? `，失败 ${failed} 章` : ''}`
        }
      }
    )
  })

  handle('chapters:summarize', async (id) => {
    const chapter = chapterRepo.get(String(id))
    if (!chapter) throw new Error('章节不存在')
    const book = bookRepo.get(chapter.bookId)
    if (!book) throw new Error('书籍不存在')
    return runTask(
      {
        kind: 'summary',
        title: `写入记忆 · 第${chapter.chapterNo}章`,
        bookId: book.id,
        refId: chapter.id
      },
      async (task) => {
        taskCenter.update(task.id, { phase: 'summary', message: '正在生成摘要与事实…' })
        const digest = await summarizeChapter(chapter.chapterNo, chapter.title, chapter.content, [], chapter.bookId)
        taskCenter.update(task.id, { phase: 'persist', message: '正在写入记忆库…' })
        await persistDigest(book, chapter.id, chapter.chapterNo, digest)
        return { result: chapterRepo.get(String(id)), message: '摘要与状态已写入记忆库' }
      }
    )
  })

  handle('chapters:check', async (id) => {
    const chapter = chapterRepo.get(String(id))
    if (!chapter) throw new Error('章节不存在')
    const book = bookRepo.get(chapter.bookId)
    if (!book) throw new Error('书籍不存在')
    return runTask(
      {
        kind: 'review',
        title: `一致性审校 · 第${chapter.chapterNo}章`,
        bookId: book.id,
        refId: chapter.id
      },
      async (task) => {
        taskCenter.update(task.id, { phase: 'context', message: '正在整理设定与事实…' })
        const pack = await buildChapterContext({
          book,
          chapterNo: chapter.chapterNo,
          chapterTitle: chapter.title,
          outline: chapter.outline,
          beats: []
        })
        taskCenter.update(task.id, { phase: 'checking', message: '正在逐条比对设定…' })
        const issues = await checkConsistency(chapter.content, pack.factsDigest, book.workType, chapter.chapterNo, undefined, undefined, book.id)
        // 结尾写完了没有，单独问一遍：整章审校对这一项不总是看得出来。这一步只审不改，
        // 所以发现没写完时不补写，只把它作为一条问题报出来
        const ending = await checkEnding(book, chapter, chapter.content)
        if (!ending.finished) issues.unshift({ type: 'logic', severity: 'high', description: `这一章没有写完：${ending.reason || '正文停在了半截'}`, evidence: '', suggestion: '接着把结尾写完。可以用「审校并修稿」，软件会照着大纲安排的结尾接着写' })
        // 只有没审出任何问题，才打上"已审校"。审出了问题的章节是"待审校"：以前只是不打标记，
        // 这一章以前被标过"已审校"时标记会一直留着，章节页就把它显示成已审校，"待审校"的数量也跟着少数
        if (issues.length) chapterRepo.unmarkReviewed(chapter.id)
        else chapterRepo.markReviewed(chapter.id)
        return {
          result: issues,
          message: issues.length ? `发现 ${issues.length} 个问题` : '未发现明显冲突'
        }
      }
    )
  })

  /**
   * 手动审校 + 自动修稿（一步完成）。
   * 任务中心记录阶段：审校 → 修稿 → 重建记忆，切页可见。
   */
  handle('chapters:reviewPending', async (bookId) => {
    const id = String(bookId)
    const book = bookRepo.get(id)
    if (!book) throw new Error('书籍不存在')
    return runTask(
      {
        kind: 'review',
        title: `批量审校 · ${book.title}`,
        bookId: book.id
      },
      async (task) => {
        const total = chapterRepo.pendingReview(id).length
        taskCenter.update(task.id, { total, message: `共 ${total} 章待审校` })
        const errors: { chapterNo: number; error: string }[] = []
        let reviewed = 0
        let fixed = 0
        /** 已经自动修过稿的章节：修过的要再审一遍，但每章只修一次 */
        const fixedOnce = new Set<string>()
        // 最多两遍：第一遍审校并修稿，第二遍复审修过的章节
        for (let round = 0; round < 2; round++) {
          for (const chapter of chapterRepo.pendingReview(id)) {
            if (taskCenter.get(task.id)?.status === 'cancelled') break
            if (round === 1 && !fixedOnce.has(chapter.id)) continue
            const done = reviewed + errors.length + (round === 1 ? fixedOnce.size : 0)
            taskCenter.update(task.id, {
              phase: 'checking',
              message: round === 1 ? `正在复审第 ${chapter.chapterNo} 章…` : `正在审校第 ${chapter.chapterNo} 章…`,
              detail: `${Math.min(done + 1, total)}/${total}`
            })
            try {
              const result = await reviewOneChapter(book, chapter, (message) => taskCenter.update(task.id, { message }))
              if (result === 'reviewed') {
                reviewed++
              } else if (result === 'fixed') {
                fixedOnce.add(chapter.id)
                fixed++
              } else if (!fixedOnce.has(chapter.id)) {
                // 第一遍就没修好。修过之后复审仍有问题的，在第二遍结束时再算
                errors.push({ chapterNo: chapter.chapterNo, error: '审校发现了问题，但没能自动修好' })
              }
            } catch (err) {
              errors.push({ chapterNo: chapter.chapterNo, error: (err as Error).message })
            }
          }
          if (taskCenter.get(task.id)?.status === 'cancelled') break
        }
        // 修过一次、复审仍有问题的章节
        for (const chapter of chapterRepo.pendingReview(id)) {
          if (fixedOnce.has(chapter.id) && !errors.some((e) => e.chapterNo === chapter.chapterNo)) {
            errors.push({ chapterNo: chapter.chapterNo, error: '自动修稿后复审仍有问题' })
          }
        }
        bookRepo.touch(book.id)
        const remaining = chapterRepo.pendingReview(id).length
        return {
          result: { reviewed, fixed, failed: errors.length, remaining, errors },
          message: errors.length
            ? `已审校 ${reviewed} 章${fixed ? `，自动修稿 ${fixed} 章` : ''}，${errors.length} 章仍有问题（保持待审校）`
            : `已审校 ${reviewed} 章${fixed ? `，自动修稿 ${fixed} 章` : ''}`
        }
      }
    )
  })

  handle('chapters:reviewFix', async (id, level) => {
    const chapterId = String(id)
    const chapter = chapterRepo.get(chapterId)
    if (!chapter) throw new Error('章节不存在')
    const book = bookRepo.get(chapter.bookId)
    if (!book) throw new Error('书籍不存在')
    // "只修严重" 只修 high；"一键自动修稿"（medium）把低等级的小毛病也一起修掉
    const minLevel: 'high' | 'low' = level === 'high' ? 'high' : 'low'

    type ReviewFixResult = {
      chapter: Chapter | null
      issues: ConsistencyIssue[]
      fixed: boolean
      fixedCount: number
      warning?: string
    }

    return runTask<ReviewFixResult>(
      {
        kind: 'reviewFix',
        title: `审校并修稿 · 第${chapter.chapterNo}章`,
        bookId: book.id,
        refId: chapterId
      },
      async (task) => {
        taskCenter.update(task.id, { phase: 'context', message: '正在整理设定与事实…' })
        const pack = await buildChapterContext({
          book,
          chapterNo: chapter.chapterNo,
          chapterTitle: chapter.title,
          outline: chapter.outline,
          beats: []
        })
        // 先确认这一章的结尾是写完的。整章审校对"没有写完"不总是看得出来，所以单独检查一遍；
        // 没写完就接着写完。已经写好的部分不动，新写的只接在后面
        let text = chapter.content
        taskCenter.update(task.id, { phase: 'ending', message: '正在确认结尾是否完整…' })
        try {
          const ending = await ensureChapterEnding(book, chapter, text)
          if (ending.content !== text) {
            text = ending.content
            taskCenter.update(task.id, { phase: 'ending', message: ending.note })
          }
        } catch (err) {
          taskCenter.update(task.id, { phase: 'ending', message: `确认结尾未完成：${(err as Error).message}` })
        }
        taskCenter.update(task.id, { phase: 'checking', message: '正在审校…' })
        const issues = await checkConsistency(text, pack.factsDigest, book.workType, chapter.chapterNo, undefined, undefined, book.id)
        const targets = issuesToFix(issues, minLevel)
        if (!targets.length) {
          if (text !== chapter.content) {
            // 结尾补上了，没有别的要改：保存补好的正文
            chapterRepo.upsert({
              bookId: book.id,
              chapterNo: chapter.chapterNo,
              volumeNo: chapter.volumeNo,
              title: chapter.title,
              content: text,
              // 补写的内容还没有经过审校，不打"已审校"
              status: chapter.status === 'published' ? 'published' : chapter.status
            })
          }
          const clean: ReviewFixResult = { chapter: chapterRepo.get(chapterId), issues, fixed: false, fixedCount: 0 }
          return { result: clean, message: text !== chapter.content ? '结尾没有写完，已接着写完' : '没有需要修改的问题' }
        }

        taskCenter.update(task.id, { phase: 'fixing', message: `正在修改 ${targets.length} 个问题…` })
        const fixed = await fixChapter(text, targets)
        if (!fixed || fixed === text) {
          const kept: ReviewFixResult = {
            chapter: chapterRepo.get(chapterId),
            issues,
            fixed: false,
            fixedCount: 0,
            warning: '这些问题没法通过小改动修好，已保留原正文。可以手动修改'
          }
          return { result: kept, message: '没能自动修改，已保留原正文' }
        }
        chapterRepo.upsert({
          bookId: book.id,
          chapterNo: chapter.chapterNo,
          volumeNo: chapter.volumeNo,
          title: chapter.title,
          content: fixed,
          // 修过的正文要再审一遍才算审校过，所以这里不打"已审校"，留给下一次审校确认
          status: chapter.status === 'published' ? 'published' : chapter.status
        })
        const updated = chapterRepo.get(chapterId)!
        taskCenter.update(task.id, { phase: 'memory', message: '正在重建摘要与记忆…' })
        try {
          const digest = await summarizeChapter(updated.chapterNo, updated.title, updated.content, [], updated.bookId)
          await persistDigest(book, chapterId, updated.chapterNo, digest)
        } catch (err) {
          console.warn('[ipc] 修稿后重建记忆失败', err)
        }
        bookRepo.touch(book.id)
        const done: ReviewFixResult = {
          chapter: chapterRepo.get(chapterId),
          issues,
          fixed: true,
          fixedCount: targets.length
        }
        return { result: done, message: `已修改 ${targets.length} 个问题` }
      }
    )
  })

  /**
   * 手动审校 + 自动修稿（一步完成）。
   * 任务中心记录阶段：审校 → 修稿 → 重建记忆，切页可见。
   */
    /* ---------------- bible ---------------- */
  handle('bible:list', (bookId) => bibleRepo.list(String(bookId)))
  handle('bible:save', (entry) => {
    const e = entry as {
      bookId: string
      kind: BibleKind
      name: string
      id?: string
      content?: string
      state?: Record<string, unknown>
      importance?: number
      locked?: boolean
    }
    bibleRepo.upsert({
      id: e.id || undefined,
      bookId: e.bookId,
      kind: e.kind,
      name: e.name,
      content: e.content || '',
      state: e.state,
      importance: e.importance,
      locked: e.locked
    })
    bookRepo.touch(e.bookId)
    return bibleRepo.list(e.bookId)
  })
  handle('bible:remove', (id) => {
    bibleRepo.remove(String(id))
  })

  /* ---------------- outline ---------------- */
  handle('outline:list', (bookId) => outlineRepo.list(String(bookId)))

  /* ---------------- memory ---------------- */
  handle('memory:overview', (bookId): MemoryOverview => {
    const id = String(bookId)
    const chapters = chapterRepo.list(id)
    const bible = bibleRepo.list(id)
    const fsList = foreshadowRepo.list(id)
    const lastSummary = [...chapters].reverse().find((c) => c.summary.trim())
    return {
      bookId: id,
      chapterCount: chapters.length,
      wordCount: chapterRepo.totalWords(id),
      bibleCount: bible.length,
      openForeshadowing: fsList.filter((f) => f.status === 'open').length,
      totalForeshadowing: fsList.length,
      lastSummaryChapter: lastSummary?.chapterNo || 0,
      volumes: volumeSummaryRepo.list(id),
      recentChapters: chapters
        .filter((c) => c.summary.trim())
        .slice(-5)
        .reverse()
        .map((c) => ({ chapterNo: c.chapterNo, title: c.title, summary: c.summary })),
      entityCount: bible.filter((b) => ['character', 'faction', 'item', 'location'].includes(b.kind)).length,
      vectorCount: embeddingRepo.count(id)
    }
  })

  handle('memory:search', async (bookId, query) => {
    const book = bookRepo.get(String(bookId))
    if (!book) throw new Error('书籍不存在')
    return retrieve(book, String(query), { topK: 20 })
  })

  handle('memory:rebuild', (bookId) => {
    const id = String(bookId)
    return runTask(
      { kind: 'index', title: '重建记忆索引', bookId: id, refId: id },
      async (task) => {
        taskCenter.update(task.id, { phase: 'index', message: '正在重新向量化全部章节…' })
        const n = await rebuildBookIndex(id)
        return { result: n, message: `索引完成：${n}` }
      }
    )
  })
  handle('memory:volumes', (bookId) => volumeSummaryRepo.list(String(bookId)))
  handle('memory:foreshadowing', (bookId) => foreshadowRepo.list(String(bookId)))
  handle('memory:addForeshadowing', (input) => {
    const i = input as { bookId: string; name: string; note?: string; plantedChapterNo?: number; resolveByChapterNo?: number }
    foreshadowRepo.upsert({ ...i })
    return foreshadowRepo.list(i.bookId)
  })
  handle('memory:resolveForeshadowing', (bookId, name) => {
    foreshadowRepo.resolve(String(bookId), String(name))
    return foreshadowRepo.list(String(bookId))
  })
  // 既定事实：让用户能看到软件记下了哪些"不能违背的事实"，记错的可以删掉
  handle('memory:facts', (bookId) => memoryRepo.factsPage(String(bookId)))
  handle('memory:removeFact', (bookId, id) => {
    memoryRepo.removeFact(String(id))
    return memoryRepo.factsPage(String(bookId))
  })
  // 审校记录：哪一章审出了什么问题。界面上要能看到，不能只存在记忆里
  handle('memory:reviewNotes', (bookId) =>
    memoryRepo.reviewNotes(String(bookId)).map((n) => ({
      ...n,
      chapterNo: reviewNoteChapterNo(n.content)
    }))
  )
  // 还没解决的审校问题。每条可以由用户手动标为已处理，也可以重新打开
  handle('review:openIssues', (bookId) => reviewIssueRepo.openOfBook(String(bookId)))
  handle('review:resolveIssue', (bookId, id) => {
    reviewIssueRepo.resolve(String(id))
    return reviewIssueRepo.openOfBook(String(bookId))
  })
  handle('review:reopenIssue', (bookId, id) => {
    reviewIssueRepo.reopen(String(id))
    return reviewIssueRepo.openOfBook(String(bookId))
  })
  handle('memory:extractStyle', (sample) => {
    const text = String(sample)
    return runTask(
      { kind: 'style', title: '提取文风卡' },
      async (task) => {
        taskCenter.update(task.id, { phase: 'analyze', message: '正在分析句式与节奏…' })
        const profile = await extractStyle(text)
        return { result: profile, message: profile ? '文风卡已提取' : '样本太短，未能提取' }
      }
    )
  })
  handle('memory:contextPreview', async (bookId, chapterNo) => {
    const id = String(bookId)
    const book = bookRepo.get(id)
    if (!book) throw new Error('书籍不存在')
    const no = Number(chapterNo) || (chapterRepo.lastCompleted(id)?.chapterNo || 0) + 1
    const outline = outlineRepo.chapters(id).find((o) => o.seq === no)
    const pack = await buildChapterContext({
      book,
      chapterNo: no,
      chapterTitle: outline?.title || `第${no}章`,
      outline: outline?.goal || '',
      beats: outline?.beats || []
    })
    return {
      chapterNo: no,
      estimatedTokens: pack.estimatedTokens,
      blocks: pack.blocks.map((b) => ({ label: b.label, tokens: b.tokens, preview: b.content.slice(0, 300) })),
      hits: pack.hits.slice(0, 10)
    }
  })

  /* ---------------- 导出 ---------------- */
  handle('export:book', async (bookId, format, saveAs) => {
    const id = String(bookId)
    const book = bookRepo.get(id)
    if (!book) throw new Error('书籍不存在')
    const fmt = format === 'epub' ? 'epub' : 'txt'
    let target: string | undefined
    if (saveAs !== false) {
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
      const safeTitle = book.title.replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || '未命名'
      const res = await dialog.showSaveDialog(win, {
        title: '导出作品',
        defaultPath: path.join(app.getPath('downloads'), `${safeTitle}.${fmt}`),
        filters:
          fmt === 'epub'
            ? [{ name: 'EPUB 电子书', extensions: ['epub'] }]
            : [{ name: '文本文件', extensions: ['txt'] }]
      })
      if (res.canceled || !res.filePath) return null
      target = res.filePath
    }
    return exportBook(id, fmt, target)
  })

  /* ---------------- cover ---------------- */
  handle('cover:read', (bookId) => readCoverAsDataUrl(String(bookId)))
  handle('cover:generate', async (bookId, brief) => {
    const id = String(bookId)
    const book = bookRepo.get(id)
    if (!book) throw new Error('书籍不存在')
    taskCenter.clearFinished('cover', id)
    const task = taskCenter.start({ kind: 'cover', title: `AI 生成封面：${book.title}`, bookId: id, refId: id })
    taskCenter.update(task.id, { phase: 'generate', message: '正在调用绘图模型…' })
    try {
      const result = await generateAiCover(id, String(brief || ''))
      taskCenter.done(task.id, undefined, '生成完成，可预览后采用')
      return result
    } catch (err) {
      taskCenter.fail(task.id, (err as Error)?.message || String(err))
      throw err
    }
  })
  handle('cover:adopt', (bookId, token) => adoptGeneratedCover(String(bookId), String(token)))
  handle('cover:pick', async (bookId) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    const result = await dialog.showOpenDialog(win, {
      title: '选择封面图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return importCover(String(bookId), result.filePaths[0])
  })

  /* ---------------- pipeline ---------------- */
  handle('pipeline:start', async (bookId, from, count, opts) => {
    if (writingRunner.isRunning()) throw new Error('已有写作任务在运行，请先等待或停止')
    // run() 内部已广播 error 事件，这里仅吞掉抛出以避免未处理拒绝
    writingRunner.run(String(bookId), Number(from) || 0, Number(count) || 1, (opts as never) || {}).catch(() => {})
    return writingRunner.getStatus()
  })
  handle('pipeline:pause', () => {
    writingRunner.pause()
    return writingRunner.getStatus()
  })
  handle('pipeline:stop', () => {
    writingRunner.stop()
    return writingRunner.getStatus()
  })
  handle('pipeline:status', () => writingRunner.getStatus())

  /* ---------------- 番茄内容标签 ---------------- */
  handle('tags:vocabulary', () => ({
    snapshot: FANQIE_TAG_SNAPSHOT,
    groups: tagVocabulary(),
    labels: TAG_GROUP_LABELS,
    limits: TAG_LIMITS
  }))
  handle('tags:suggest', async (bookId) => {
    const book = bookRepo.get(String(bookId))
    if (!book) throw new Error('书籍不存在')
    return runTask(
      { kind: 'tags', title: '自动选标签', bookId: book.id, refId: book.id },
      async (task) => {
        taskCenter.update(task.id, { phase: 'analyze', message: '正在按番茄词表匹配…' })
        const pick = await suggestFanqieTags(book)
        const saved = { ...pick, vocabulary: FANQIE_TAG_SNAPSHOT, analyzedAt: Date.now() }
        bookRepo.update(book.id, { fanqieTags: saved })
        const count = saved.plot.length + saved.character.length + saved.emotion.length + saved.world.length
        return {
          result: { pick: saved, book: bookRepo.get(book.id) },
          message: count ? `已选 ${count} 个标签` : '没有找到贴切的标签'
        }
      }
    )
  })
  handle('tags:save', (bookId, pick) => {
    const book = bookRepo.get(String(bookId))
    if (!book) throw new Error('书籍不存在')
    const normalized = { ...normalizeTagPick(pick as never), vocabulary: FANQIE_TAG_SNAPSHOT, analyzedAt: Date.now() }
    bookRepo.update(book.id, { fanqieTags: normalized })
    return { pick: normalized, book: bookRepo.get(book.id) }
  })

  /* ---------------- 自动更新 ---------------- */
  handle('update:state', () => updater.getState())
  handle('update:check', () => updater.check(false))
  handle('update:download', () => updater.download())
  handle('update:install', () => {
    updater.install()
    return true
  })

  /* ---------------- 后台任务 ---------------- */
  handle('tasks:list', () => taskCenter.list())
  handle('tasks:get', (id) => taskCenter.get(String(id)))
  handle('tasks:cancel', (id) => {
    taskCenter.cancel(String(id))
    return taskCenter.get(String(id))
  })

  /* ---------------- publish ---------------- */
  handle('publish:status', () => fanqie.status())
  handle('publish:open', () => fanqie.open(true))
  handle('publish:close', () => fanqie.close())
  handle('publish:probe', () => fanqie.pageProbe())
  handle('publish:captures', () => fanqie.readCaptures())
  handle('publish:clearCaptures', () => fanqie.clearCaptures())
  handle('publish:templates', () => captureRepo.list())
  handle('publish:saveCapture', (capture, role, name) => {
    fanqie.saveCapture([capture as RawCapture], role as never, String(name))
    return captureRepo.list()
  })
  handle('publish:setRole', (id, role) => {
    captureRepo.setRole(String(id), role as never)
    return captureRepo.list()
  })
  handle('publish:removeTemplate', (id) => {
    captureRepo.remove(String(id))
    return captureRepo.list()
  })
  handle('publish:updateTemplate', (id, patch) => {
    const p = patch as { name?: string; body?: string }
    if (p.name !== undefined) captureRepo.rename(String(id), p.name)
    if (p.body !== undefined) captureRepo.updateBody(String(id), p.body)
    return captureRepo.list()
  })
  handle('publish:replay', (id, vars) => {
    const tpl = captureRepo.list().find((t) => t.id === String(id))
    if (!tpl) throw new Error('模板不存在')
    return runTask(
      { kind: 'replay', title: `回放接口 · ${tpl.role}`, refId: tpl.id },
      async (task) => {
        taskCenter.update(task.id, { phase: 'replay', message: '正在回放请求…' })
        const res = await fanqie.replay(tpl, vars as never)
        return { result: res, message: `HTTP ${res.status}` }
      }
    )
  })
  handle('publish:fill', (title, content) => fanqie.fillEditor(String(title), String(content)))
  /**
   * 勾选到番茄后台。
   * pick 由前端传入当前界面的选择（可能还没点保存），
   * 这里先按作品类型校验并落库，再执行勾选——避免"界面已选、库里为空"导致失败。
   */
  handle('publish:applyTags', (bookId, pick) => {
    const book = bookRepo.get(String(bookId))
    if (!book) throw new Error('书籍不存在')
    const source = (pick as never) || book.fanqieTags
    const normalized = normalizeTagPick(source)
    const count = normalized.plot.length + normalized.character.length + normalized.emotion.length + normalized.world.length
    if (!count) throw new Error('请先选择内容标签（可以点「自动选择」）')
    const saved = { ...normalized, vocabulary: FANQIE_TAG_SNAPSHOT, analyzedAt: Date.now() }
    bookRepo.update(book.id, { fanqieTags: saved })
    return runTask(
      { kind: 'publishTags', title: '勾选内容标签到后台', bookId: book.id, refId: book.id },
      async (task) => {
        taskCenter.update(task.id, { phase: 'open', message: '正在打开番茄后台…' })
        const r = (await fanqie.applyTags(saved)) as { ok?: boolean; missing?: string[] }
        const message = r && r.ok ? '已勾选完成，请在后台确认' : `部分未勾上：${(r && r.missing) || []}`
        return { result: r, message }
      }
    )
  })
  handle('publish:readTags', () => fanqie.readTags())
  handle('publish:publishChapter', (bookId, chapterId, mode) => {
    const bid = String(bookId)
    const cid = String(chapterId)
    const m = mode as 'api' | 'dom' | 'manual'
    return runTask(
      { kind: 'publish', title: '发布到番茄', bookId: bid, refId: cid },
      async (task) => {
        let chapter = chapterRepo.get(cid)
        const book = bookRepo.get(bid)
        if (!chapter || !book || chapter.bookId !== bid) throw new Error('章节或作品不存在')
        if (!chapter.content.trim()) throw new Error('章节正文为空，无法发布')

        // 发布前自动补齐未完成的 AI 审校和修稿。通过后直接发布，不要求用户逐章手动打开检查。
        // 若模型修过稿，必须再审一次确认新正文；最多三轮，避免对同一章无限改写。
        for (let round = 0; !chapter.reviewDoneAt && round < 3; round++) {
          taskCenter.update(task.id, {
            phase: round === 0 ? 'quality-check' : 'quality-recheck',
            message: round === 0 ? `发布前自动审校第 ${chapter.chapterNo} 章…` : `自动修稿后复审第 ${chapter.chapterNo} 章…`
          })
          const result = await reviewOneChapter(book, chapter, (message) => taskCenter.update(task.id, { message }))
          chapter = chapterRepo.get(cid)
          if (!chapter) throw new Error('审校过程中章节已不存在')
          if (result === 'failed' && !chapter.reviewDoneAt) break
        }
        if (!chapter.reviewDoneAt) {
          const open = reviewIssueRepo.open(bid, chapter.chapterNo)
          const summary = open.slice(0, 3).map((issue) => issue.description).join('；')
          throw new Error(`发布前自动审校未能确认第 ${chapter.chapterNo} 章通过，已暂停发布。${summary ? `待处理问题：${summary}` : '可以重试自动审校，或在编辑器中处理问题后再发布。'}`)
        }

        taskCenter.update(task.id, { phase: 'publish', message: '正在提交到番茄后台…' })
        const res = await fanqie.publishChapter(bid, cid, m)
        return { result: res, message: res.message }
      }
    )
  })
  handle('publish:jobs', (bookId) => publishRepo.list(String(bookId)))

  /* ---------------- misc ---------------- */
  handle('misc:copy', (text) => clipboard.writeText(String(text)))
  handle('misc:persist', () => {
    // 如实返回落盘结果：失败时返回 false，不假报成功
    return persistNow()
  })
  handle('misc:wordCount', (text) => countWords(String(text)))
  handle('misc:openCover', async (bookId) => {
    const p = path.join(getDataDir(), 'covers', `${bookId}.png`)
    if (fs.existsSync(p)) await shell.openPath(p)
  })

  // 运行器事件广播
  writingRunner.on('event', (e: PipelineEvent) => broadcast('pipeline:event', e))
  // 后台任务事件广播（去AI味 / 审校 / 修稿 / 写记忆）
  taskCenter.on('task', (t) => broadcast('task:event', t))
}
