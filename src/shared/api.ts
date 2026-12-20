/**
 * 渲染进程可调用的 API 契约（preload 注入 window.api）
 */
import type {
  AppSettings,
  AppTask,
  BibleEntry,
  BibleKind,
  GenreHeatReport,
  Book,
  BookCreateInput,
  CapturedRequest,
  Chapter,
  ConceptOption,
  ConceptRequest,
  ConsistencyIssue,
  FanqieTagPick,
  Foreshadowing,
  MemoryOverview,
  ModelAbilities,
  ModelSettings,
  OutlineNode,
  PipelineEvent,
  PipelineStatus,
  ProviderInput,
  ProviderProfile,
  ReviewIssue,
  PublishJob,
  StyleProfile,
  TestModelResult,
  VolumeSummary,
  WorkType
} from './types'

export interface ConceptResult {
  options: ConceptOption[]
}

export interface CreateResult {
  book: Book
  warning?: string
}

export interface WriteResult {
  chapter: Chapter
  issues: ConsistencyIssue[]
}

export interface PublishResult {
  job: PublishJob
  message: string
  detail?: unknown
}

export interface MemorySearchHit {
  refType: string
  refId: string
  chapterNo: number
  title: string
  text: string
  score: number
  sources: string[]
}

export interface ExportResult {
  path: string
  format: 'txt' | 'epub'
  bytes: number
  chapters: number
}

export interface ContextPreview {
  chapterNo: number
  estimatedTokens: number
  blocks: { label: string; tokens: number; preview: string }[]
  hits: MemorySearchHit[]
}

/** 在线语音服务的种类 */
export type SpeechProviderKind = 'microsoft' | 'tencent' | 'volcengine' | 'openai'

/** 给界面看的一家语音服务配置：密钥只说明是否已填写，不显示明文 */
export interface SpeechProviderView {
  kind: SpeechProviderKind
  name: string
  enabled: boolean
  baseUrl: string
  appId: string
  cluster: string
  voice: string
  hasKey: boolean
  hasKey2: boolean
  keyHint: string
  key2Hint: string
}

/** 保存或试听一家语音服务时填写的内容。密钥留空表示沿用已保存的 */
export interface SpeechProviderInput {
  kind: SpeechProviderKind
  name?: string
  enabled?: boolean
  baseUrl?: string
  appId?: string
  cluster?: string
  voice?: string
  apiKey?: string
  apiKey2?: string
}

export interface XmApi {
  app: {
    info(): Promise<{
      version: string
      dataDir: string
      dbPath: string
      /** 数据目录是否是用户另外指定的位置 */
      customDataDir?: boolean
      /** 软件默认的数据目录位置 */
      defaultDataDir?: string
      platform: string
      arch: string
      platformLabel: string
      electron: string
    }>
    /**
     * 题材热度：番茄公开排行榜上，每种题材现在有多少人在读。
     * 一天以内读过就直接用上次的结果；refresh 为 true 时重新读（要两三分钟）
     */
    genreHeat(refresh?: boolean): Promise<GenreHeatReport>
    /** 以前读过的题材热度；没有或太旧时返回 null */
    openDataDir(): Promise<void>
    openPath(p: string): Promise<void>
    /**
     * 更改数据目录的位置（弹出文件夹选择框）。
     * moveData 为 true 时把现有数据一起复制过去，核对无误后才切换，原数据保留。
     * 返回 null 表示用户取消了选择。更改后需要重启软件才生效。
     */
    changeDataDir(moveData: boolean): Promise<{
      dataDir: string
      moved: boolean
      needsRestart: boolean
      custom: boolean
    } | null>
    /** 恢复到默认的数据目录位置。返回 null 表示用户取消了 */
    resetDataDir(): Promise<{ dataDir: string; needsRestart: boolean; custom: boolean } | null>
    /** 这台电脑上的各个盘，以及各自的剩余空间 */
    listDrives(): Promise<{ letter: string; free: number; total: number; isCurrent: boolean }[]>
    /** 书库目前占用的空间（字节） */
    dataDirSize(): Promise<number>
    /** 打开文件夹选择框，只返回选中的路径（不移动任何东西）。用户取消时返回 null */
    pickFolder(defaultPath?: string): Promise<string | null>
    /** 把书库移到指定的文件夹，书库一起复制过去。更改后需要重启软件才生效 */
    moveDataDirTo(target: string): Promise<{ dataDir: string; moved: boolean; needsRestart: boolean; custom: boolean }>
    /** 打开 Windows 的语音设置页，那里可以添加更多语音 */
    openSpeechSettings(): Promise<void>
    /** 自绘标题栏上的窗口按钮：最小化 / 最大化或还原 / 关闭 */
    winMinimize(): Promise<void>
    winToggleMaximize(): Promise<boolean>
    winClose(): Promise<void>
    winIsMaximized(): Promise<boolean>
    /** 最大化状态变化（双击标题栏、系统快捷键也会触发）。返回取消监听的函数 */
    onWinMaximized(cb: (maximized: boolean) => void): () => void
  }
  speech: {
    /** 已配置的在线语音服务，以及当前启用的是哪一家（空字符串 = 用 Windows 自带的语音） */
    list(): Promise<{ active: SpeechProviderKind; providers: SpeechProviderView[] }>
    /** 某家服务可选的中文音色 */
    voices(kind: SpeechProviderKind): Promise<{ id: string; label: string; gender: 'female' | 'male' }[]>
    /** 保存一家服务的配置。密钥留空表示沿用已保存的 */
    save(input: SpeechProviderInput): Promise<void>
    remove(kind: SpeechProviderKind): Promise<void>
    /** 选择用哪一家。传空字符串表示用 Windows 自带的语音 */
    setActive(kind: SpeechProviderKind | ''): Promise<void>
    /** 试听一句。成功时返回可直接播放的音频 */
    test(input: SpeechProviderInput): Promise<{ ok: true; audio: string; mimeType: string } | { ok: false; message: string }>
    /** 把一句话合成为音频（朗读时逐句调用） */
    synthesize(text: string, rate: number, volume: number): Promise<{ audio: string; mimeType: string }>
  }
  settings: {
    get(): Promise<AppSettings>
    save(patch: Partial<AppSettings>): Promise<AppSettings>
    test(model?: ModelSettings): Promise<TestModelResult>
    /** 拉取模型列表；传入 providerId 时结果同时写进该供应商记录，下次打开表单免拉取 */
    models(model?: ModelSettings & { providerId?: string }): Promise<ModelAbilities[]>
    /** 测试向量模型是否可用；不可用时检索会回退本地哈希 */
    testEmbedding(model?: ModelSettings): Promise<{
      ok: boolean
      mode: 'remote' | 'local'
      dim?: number
      message: string
      latencyMs?: number
    }>
  }
  providers: {
    list(): Promise<ProviderProfile[]>
    create(input: ProviderInput, activate?: boolean): Promise<{ providers: ProviderProfile[]; settings: AppSettings }>
    update(id: string, patch: Partial<ProviderInput>): Promise<{ providers: ProviderProfile[]; settings: AppSettings }>
    remove(id: string): Promise<{ providers: ProviderProfile[]; settings: AppSettings }>
    activate(id: string): Promise<{ providers: ProviderProfile[]; settings: AppSettings }>
  }
  books: {
    list(): Promise<Book[]>
    get(id: string): Promise<Book | null>
    concept(req: ConceptRequest): Promise<ConceptOption[]>
    create(input: BookCreateInput): Promise<CreateResult>
    createBlank(input: {
      title: string
      workType?: WorkType
      genre?: string
      synopsis?: string
      tags?: string[]
      targetChapters?: number
      wordsPerChapter?: number
    }): Promise<Book>
    update(id: string, patch: Partial<Book>): Promise<Book | null>
    remove(id: string): Promise<void>
    generateBible(id: string): Promise<number>
    generateVolumes(id: string): Promise<number>
    /** 短故事：生成/重建 7 拍故事结构 */
    generateStructure(id: string): Promise<OutlineNode | null>
  }
  chapters: {
    list(bookId: string, withContent?: boolean): Promise<Chapter[]>
    get(id: string): Promise<Chapter | null>
    save(id: string, patch: Partial<Chapter>): Promise<Chapter | null>
    remove(id: string): Promise<void>
    write(bookId: string, chapterNo?: number): Promise<WriteResult>
    rewrite(bookId: string, chapterNo: number): Promise<WriteResult>
    generateOutlines(bookId: string, from: number, count: number): Promise<OutlineNode[]>
    summarize(id: string): Promise<Chapter | null>
    /** 本书去AI味进度：待处理 / 已处理 / 总数 */
    deAiPending(bookId: string): Promise<{
      pending: number
      done: number
      total: number
      chapters: { id: string; chapterNo: number; title: string }[]
    }>
    /** 采纳某章的去AI味结果（备份原稿 + 打标记 + 重建记忆） */
    deAiAdopt(chapterId: string, text: string): Promise<{ chapter: Chapter | null; hasBackup: boolean }>
    /** 回滚到去AI味之前的原稿 */
    deAiRollback(chapterId: string): Promise<{ chapter: Chapter | null; restoredAt: number }>
    /** 批量去AI味；force=true 才重跑已处理过的章节 */
    deAiBatch(
      bookId: string,
      opts?: { force?: boolean; limit?: number; chapterIds?: string[] }
    ): Promise<{ processed: number; failed: number; skipped: number; message: string; errors?: { chapterNo: number; error: string }[] }>
    /** 去 AI 味：只返回改写预览，不写库 */
    deAi(
      id: string,
      hint?: string
    ): Promise<{ text: string; changed: boolean; beforeLength: number; afterLength: number }>
    check(id: string): Promise<ConsistencyIssue[]>
    /** 审校本书所有待审校章节（审校失败过的、或正文改过之后还没重审的） */
    /** 审校所有待审章节：有问题的先自动修稿，修完复审；修不好的保持待审校 */
    reviewPending(bookId: string): Promise<{ reviewed: number; fixed?: number; failed: number; remaining: number; errors?: { chapterNo: number; error: string }[] }>
    /** 审校并按级别自动修稿（high = 只修严重；medium = 严重+中等） */
    reviewFix(
      id: string,
      level?: 'high' | 'medium'
    ): Promise<{ chapter: Chapter | null; issues: ConsistencyIssue[]; fixed: boolean; fixedCount: number; warning?: string }>
  }
  bible: {
    list(bookId: string): Promise<BibleEntry[]>
    save(entry: Partial<BibleEntry> & { bookId: string; kind: BibleKind; name: string }): Promise<BibleEntry[]>
    remove(id: string): Promise<void>
  }
  outline: {
    list(bookId: string): Promise<OutlineNode[]>
  }
  memory: {
    /** 索引因配置变更被自动重建时触发 */
    onAutoRebuilt(cb: (list: { bookId: string; title: string; reason: string }[]) => void): () => void
    overview(bookId: string): Promise<MemoryOverview>
    search(bookId: string, query: string): Promise<MemorySearchHit[]>
    rebuild(bookId: string): Promise<number>
    volumes(bookId: string): Promise<VolumeSummary[]>
    foreshadowing(bookId: string): Promise<Foreshadowing[]>
    addForeshadowing(input: { bookId: string; name: string; note?: string; plantedChapterNo?: number; resolveByChapterNo?: number }): Promise<Foreshadowing[]>
    resolveForeshadowing(bookId: string, name: string): Promise<Foreshadowing[]>
    /** 既定事实：最近记下的若干条和总数 */
    facts(bookId: string): Promise<{ total: number; items: { id: string; content: string; chapterNo: number }[] }>
    /** 删掉一条记错的事实，返回剩下的 */
    removeFact(bookId: string, id: string): Promise<{ total: number; items: { id: string; content: string; chapterNo: number }[] }>
    /** 审校记录：哪一章审出了什么问题，新的在前 */
    reviewNotes(bookId: string): Promise<{ id: string; chapterNo: number; content: string; createdAt: number }[]>
    /** 还没解决的审校问题（每次审校都会先复核这些，没解决的不会因为下一次没再提而消失） */
    openIssues(bookId: string): Promise<ReviewIssue[]>
    /** 把一个审校问题标为已处理，返回剩下没解决的 */
    resolveIssue(bookId: string, id: string): Promise<ReviewIssue[]>
    /** 把一个已处理的问题重新标为未解决，返回没解决的 */
    reopenIssue(bookId: string, id: string): Promise<ReviewIssue[]>
    extractStyle(sample: string): Promise<StyleProfile | null>
    contextPreview(bookId: string, chapterNo?: number): Promise<ContextPreview>
  }
  exporter: {
    book(bookId: string, format: 'txt' | 'epub', saveAs?: boolean): Promise<ExportResult | null>
  }
  /** 作品封面读取、AI 生成与图片导入 */
  cover: {
    /** 这本书的封面图片；没有封面时返回 null */
    read(bookId: string): Promise<string | null>
    /** 使用当前启用供应商的绘图模型生成一张候选封面 */
    generate(bookId: string, brief?: string): Promise<{ token: string; dataUrl: string; model: string }>
    /** 将候选封面设为作品封面 */
    adopt(bookId: string, token: string): Promise<{ path: string; dataUrl: string }>
    /** 选一张现成的图片（例如在番茄生成的封面）用作这本书的封面。取消选择时返回 null */
    pick(bookId: string): Promise<{ path: string; dataUrl: string; warning?: string } | null>
  }
  /** 后台任务中心：去AI味 / 审校 / 修稿 / 写记忆 / 标签 / 发布等慢操作 */
  /** 自动更新（GitHub Releases） */
  update: {
    state(): Promise<{
      status: 'idle' | 'checking' | 'available' | 'not-available' | 'error'
      version?: string
      releaseNotes?: string
      releaseDate?: string
      progress: number
      downloading: boolean
      downloaded: boolean
      error?: string
      currentVersion: string
    }>
    check(): Promise<unknown>
    download(): Promise<unknown>
    install(): Promise<boolean>
    onState(cb: (s: unknown) => void): () => void
  }
  tasks: {
    list(): Promise<AppTask[]>
    get(id: string): Promise<AppTask | null>
    cancel(id: string): Promise<AppTask | null>
    onEvent(cb: (t: AppTask) => void): () => void
  }
  pipeline: {
    start(
      bookId: string,
      from: number,
      count: number,
      opts?: { autoReview?: boolean; consistencyCheck?: boolean; untilComplete?: boolean }
    ): Promise<PipelineStatus>
    pause(): Promise<PipelineStatus>
    stop(): Promise<PipelineStatus>
    status(): Promise<PipelineStatus>
    onEvent(cb: (e: PipelineEvent) => void): () => void
  }
  /** 番茄阅读标签（主分类 / 主题 / 角色 / 情节） */
  tags: {
    vocabulary(bookId?: string): Promise<{
      snapshot: string
      mode: 'novel' | 'short'
      groups: Record<string, string[]>
      limits: Record<string, number>
    }>
    suggest(bookId: string): Promise<{ pick: FanqieTagPick; book: Book }>
    save(bookId: string, pick: FanqieTagPick): Promise<{ pick: FanqieTagPick; book: Book }>
  }
  publish: {
    status(): Promise<{ loggedIn: boolean; url: string; userName?: string; cookieCount: number; capturedTemplates: number }>
    open(): Promise<void>
    close(): Promise<void>
    probe(): Promise<unknown>
    captures(): Promise<unknown[]>
    clearCaptures(): Promise<void>
    saveCapture(capture: unknown, role: CapturedRequest['role'], name: string): Promise<CapturedRequest[]>
    templates(): Promise<CapturedRequest[]>
    setRole(id: string, role: CapturedRequest['role']): Promise<CapturedRequest[]>
    removeTemplate(id: string): Promise<CapturedRequest[]>
    updateTemplate(id: string, patch: { name?: string; body?: string }): Promise<CapturedRequest[]>
    replay(id: string, vars: Record<string, string | number>): Promise<{ ok: boolean; status: number; body: string; error?: string }>
    fill(title: string, content: string): Promise<{ titleFound: boolean; editorFound: boolean; method: string }>
    publishChapter(bookId: string, chapterId: string, mode: 'api' | 'dom' | 'manual'): Promise<PublishResult>
    jobs(bookId: string): Promise<PublishJob[]>
    applyTags(bookId: string, pick?: FanqieTagPick): Promise<unknown>
    readTags(): Promise<unknown>
  }
}

declare global {
  interface Window {
    api: XmApi
  }
}
