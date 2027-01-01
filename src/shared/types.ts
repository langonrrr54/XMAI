/**
 * 全应用共享类型定义（主进程 / 渲染进程共用）
 * 所有时间戳均为毫秒时间戳；所有 id 为字符串。
 */

export type BookStatus = 'planning' | 'writing' | 'paused' | 'completed'
export type WorkType = 'novel' | 'short'
/** 界面主题：深色 / 浅色 / 午夜蓝 / 墨绿 / 樱粉 / 暖纸 */
export type ThemeMode = 'dark' | 'light' | 'midnight' | 'forest' | 'sakura' | 'paper'
export type AccentColor = 'amber' | 'blue' | 'green' | 'violet' | 'rose' | 'cyan' | 'red' | 'pink' | 'indigo' | 'orange'
export type ChapterStatus = 'planned' | 'drafted' | 'reviewed' | 'published'
export type BibleKind =
  | 'world'      // 世界观 / 时代 / 地理
  | 'power'      // 力量体系 / 等级
  | 'character'  // 人物
  | 'location'   // 地点
  | 'item'       // 道具 / 功法 / 装备
  | 'faction'    // 势力 / 组织
  | 'rule'       // 硬性设定（不可违背）
  | 'timeline'   // 大事记

/**
 * 番茄后台「内容标签」。标签不分男女频，所有作品用同一套词表。
 * 番茄页面上的规则：情节最多 4 个、人设最多 4 个、情感最多 2 个、世界观最多 1 个。
 * 词表见 src/main/publish/tags.ts
 */
export interface FanqieTagPick {
  plot: string[]
  character: string[]
  emotion: string[]
  world: string[]
  /** 词表快照日期（2027-01-01 起是内容标签），没有时表示更早保存的 */
  vocabulary?: string
  /** 生成时间（毫秒） */
  analyzedAt?: number
  /** 以下是 2027-01 之前保存的旧字段（阅读标签、短故事分类），只为读出旧记录保留，不再使用 */
  main?: string
  theme?: string[]
  background?: string[]
  mode?: 'novel' | 'short'
}

export interface Book {
  id: string
  title: string
  subtitle: string
  synopsis: string
  tags: string[]
  genre: string
  coverPath: string
  status: BookStatus
  workType: WorkType
  targetChapters: number
  wordsPerChapter: number
  styleProfile: StyleProfile | null
  concept: ConceptOption | null
  /** 番茄阅读标签（自动选形结果，可手改） */
  fanqieTags?: FanqieTagPick | null
  createdAt: number
  updatedAt: number
}

export interface StyleProfile {
  tone: string            // 叙事基调
  pov: string             // 人称与视角
  sentence: string        // 句式特征
  dialogue: string        // 对白风格
  pacing: string          // 节奏
  taboos: string[]        // 禁忌 / 避免项
  sample: string          // 文风样例
}

export interface ConceptOption {
  title: string
  synopsis: string
  tags: string[]
  genre: string
  hook: string
  protagonist: string
  goldenFinger: string
  sellingPoints: string[]
  openingScene: string
  /** 主线句：谁 + 在什么困境下 + 为了什么目标 + 对抗什么力量 + 最终得到或失去什么 */
  mainline?: string
  /** 短故事专用：故事结构预览 */
  structure?: string
}

export interface Chapter {
  id: string
  bookId: string
  volumeNo: number
  chapterNo: number
  title: string
  outline: string
  content: string
  status: ChapterStatus
  wordCount: number
  summary: string
  keyEvents: string[]
  /** 检索关键词（摘要时生成），没有 embedding 模型时靠它提升召回 */
  searchTerms?: string[]
  /** 最后一次去AI味完成时间戳；0 = 没做过 */
  deaiDoneAt?: number
  /** 最后一次审校完成时间戳；0 = 待审校（没审成功过，或正文改过之后还没重审） */
  reviewDoneAt?: number
  createdAt: number
  updatedAt: number
}

export interface BibleEntry {
  id: string
  bookId: string
  kind: BibleKind
  name: string
  content: string
  state: Record<string, unknown>
  importance: number
  locked: boolean
  updatedAt: number
  /** 这条档案最后一次被更新的章号 */
  lastChapterNo: number
  /** 这个人物或设定最后一次在正文里出场的章号 */
  lastSeenChapterNo?: number
}

export interface OutlineNode {
  id: string
  bookId: string
  level: 'volume' | 'chapter'
  seq: number
  parentSeq: number
  title: string
  goal: string
  beats: string[]
  status: 'pending' | 'done'
}

/** 伏笔类型，对应番茄作家课堂的伏笔五分类 */
export type ForeshadowingKind = '主线' | '人物' | '道具' | '世界观' | '误导'

export interface Foreshadowing {
  id: string
  bookId: string
  name: string
  note: string
  plantedChapterNo: number
  resolveByChapterNo: number
  status: 'open' | 'resolved' | 'abandoned'
  /** 未分类时为空字符串（旧书库里的伏笔） */
  kind?: ForeshadowingKind | ''
  updatedAt: number
}

export interface VolumeSummary {
  volumeNo: number
  content: string
  updatedAt: number
}

export interface ConsistencyIssue {
  type: 'setting' | 'timeline' | 'character' | 'power' | 'logic' | 'repetition' | 'style'
  severity: 'low' | 'medium' | 'high'
  description: string
  evidence: string
  suggestion: string
}

/** 记在档案里的一条审校问题。每次审校都会先复核还没解决的，不会因为下一次没再提而消失 */
export interface ReviewIssue {
  id: string
  bookId: string
  chapterNo: number
  type: string
  severity: string
  description: string
  /** open：还没解决；closed：审校复核后关掉的，审校以后又报它会重新打开；resolved：用户手动标为已处理 */
  status: 'open' | 'closed' | 'resolved'
  createdAt: number
  updatedAt: number
}

export interface MemoryOverview {
  bookId: string
  chapterCount: number
  wordCount: number
  bibleCount: number
  openForeshadowing: number
  totalForeshadowing: number
  lastSummaryChapter: number
  volumes: VolumeSummary[]
  recentChapters: { chapterNo: number; title: string; summary: string }[]
  entityCount: number
  vectorCount: number
}

export interface ConceptRequest {
  idea: string
  /** 全自动：用户不提供灵感/风格，由 AI 自主决定题材、受众与写法 */
  auto?: boolean
  workType?: WorkType
  genre?: string
  audience?: string
  lengthHint?: number
  styleHint?: string
  count?: number
}

export interface BookCreateInput {
  concept: ConceptOption
  workType: WorkType
  targetChapters: number
  wordsPerChapter: number
  styleProfile?: StyleProfile | null
  autoOutline?: boolean
}

/** 供应商的接口协议。openai 为默认；anthropic 走 Claude 原生 /v1/messages */
export type ApiFormat = 'openai' | 'anthropic'

export interface ModelSettings {
  baseUrl: string
  apiKey: string
  /** 接口协议；旧配置没有此字段时按 openai 处理 */
  apiFormat?: ApiFormat
  /** 各用途模型分工，留空则回退到 defaultModel */
  models: {
    default: string
    planner: string
    writer: string
    summarizer: string
    judge: string
    embedding: string
    image: string
  }
  temperature: number
  /**
   * 思考强度：有的模型回答前会先思考，思考得越久答得越稳、也越慢（审一章可能要想 3 分钟）。
   * 按模型各设各的：key 是模型名，值是选的档（low/high/max……）；没有这个模型或值为空 = 跟随模型默认。
   * 每个模型支持哪几档、各叫什么名字，软件从模型服务读出
   */
  reasoningEfforts?: Record<string, string>
  concurrency: number
  /** 服务商附加请求头，JSON 字符串 */
  extraHeaders: string
  /** 上次拉取到的可用模型列表（缓存，避免每次重开表单都要重新拉取） */
  fetchedModels?: string[]
  /**
   * 上次拉取到的各模型能力（缓存）：每个模型支持哪些思考档、最大输出多少。
   * 输出上限用它：模型支持多少就是多少，软件不另外规定
   */
  modelAbilities?: ModelAbilities[]
}

/** 一个模型的能力，从模型服务读出 */
export interface ModelAbilities {
  /** 各模型的 id */
  id: string
  /** 这个模型最大的单次输出；服务没说时为 0 */
  maxOutputTokens: number
  /** 这个模型支持的思考强度档（如 low/high/max），服务没说或模型不思考时为空 */
  efforts: string[]
  /** 这个模型默认的思考强度；没说时为空 */
  defaultEffort?: string
  /** 模型服务明确说这个模型不能思考时为 false；没说时不确定，按能思考处理 */
  supportsReasoning?: boolean
}

/** 一套已保存的供应商配置（可多套并存，切换即生效） */
export interface ProviderProfile {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  /** 模型分工，加上跟它一起存的按模型思考强度（reasoningEfforts）和各模型的能力（modelAbilities） */
  models: ModelSettings['models'] & { reasoningEfforts?: Record<string, string>; modelAbilities?: ModelAbilities[] }
  temperature: number
  maxTokens: number
  extraHeaders: string
  /** 接口协议：openai 兼容 或 anthropic 原生 */
  apiFormat?: ApiFormat
  /** 上次拉取到的模型列表 */
  fetchedModels?: string[]
  /** 来源预设 id（custom / deepseek / openai ...） */
  preset: string
  active: boolean
  createdAt: number
  updatedAt: number
}

export type ProviderInput = Omit<ProviderProfile, 'id' | 'active' | 'createdAt' | 'updatedAt'> & Partial<Pick<ProviderProfile, 'maxTokens'>>

export interface AppSettings {
  model: ModelSettings
  fanqie: {
    writerUrl: string
    /** 作者笔名：印在封面上，需要和番茄后台注册的笔名一致 */
    penName: string
    autoPublish: boolean
    useApiReplay: boolean
    publishDelayMs: number
  }
  writing: {
    autoReview: boolean
    consistencyCheck: boolean
    /** 写完后自动去 AI 味：只改表达不改情节，原稿会备份。默认开启 */
    autoDeAi?: boolean
    /** 上下文预算（tokens）；0 表示自动，由软件按书的篇幅决定 */
    contextBudget: number
  }
  ui: { theme: ThemeMode; accent: AccentColor }
}

export interface PublishJob {
  id: string
  bookId: string
  chapterId: string
  platform: 'fanqie'
  status: 'pending' | 'running' | 'success' | 'failed' | 'need_manual'
  payload: Record<string, unknown>
  result: Record<string, unknown> | null
  error: string
  createdAt: number
  updatedAt: number
}

export interface FanqieSession {
  loggedIn: boolean
  url: string
  userName?: string
  cookieCount: number
  capturedTemplates: number
}

export interface CapturedRequest {
  id: string
  name: string
  method: string
  url: string
  headers: Record<string, string>
  body: string
  contentType: string
  createdAt: number
  /** 用户标注用途 */
  role: 'publish' | 'create_draft' | 'save_content' | 'query' | 'unknown'
}

export interface EndingJudgement {
  complete: boolean
  reason: string
  missing: string[]
  suggestChapters: number
}

export interface PipelineStatus {
  running: boolean
  bookId: string | null
  mode: 'chapters' | 'outline' | 'full' | null
  current: number
  done: number
  total: number
  phase: string
  message: string
  error: string
  startedAt: number
  /** 正在写的这一章已经写出的字数（写正文时才有），进度条按它走 */
  streamedChars?: number
  /** 这本书一章的目标字数 */
  wordsPerChapter?: number
}

/** 榜单上的一本书 */
export interface RankBook {
  title: string
  author: string
  /** 在读人数（万人） */
  readers: number
}

/** 一种题材现在的热度：番茄排行榜上，这个题材的榜单前几本书一共有多少人在读 */
export interface GenreHeat {
  gender: 'male' | 'female'
  /** 番茄排行榜的分类编号 */
  id: number
  /** 番茄上的分类名 */
  name: string
  /** 对应软件里新建书时可以选的题材 */
  genre: string
  /** 榜单前几本书的在读人数加起来（万人） */
  heat: number
  books: RankBook[]
  /** 榜单的统计截止时间（番茄页面上写的） */
  until?: string
  /** 读不到这个榜单时说明原因 */
  error?: string
}

/** 全部题材的热度，男频和女频各一份，按热度从高到低排 */
export interface GenreHeatReport {
  /** 读取时间 */
  at: number
  /** 榜单的统计截止时间 */
  until: string
  male: GenreHeat[]
  female: GenreHeat[]
}

/** 后台任务类型：慢操作都走任务中心，便于跨页面显示进度 */
export type TaskKind =
  | 'deai'
  | 'review'
  | 'reviewFix'
  | 'summary'
  | 'rewrite'
  | 'chapters'
  | 'concept'
  | 'bookInit'
  | 'bible'
  | 'volumes'
  | 'structure'
  | 'outlines'
  | 'index'
  | 'style'
  | 'cover'
  | 'test'
  | 'models'
  | 'tags'
  | 'genreHeat'
  | 'publish'
  | 'publishTags'
  | 'replay'

export interface AppTask {
  id: string
  kind: TaskKind
  title: string
  bookId?: string
  /** 关联对象：章节 id 或书籍 id */
  refId?: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  /** 0~100 */
  progress: number
  phase: string
  message: string
  /** 例如 "3/8" */
  detail: string
  total?: number
  error?: string
  /** 任务产物：例如去AI味改写稿 */
  result?: unknown
  startedAt: number
  updatedAt: number
  finishedAt?: number
}
export interface PipelineEvent {
  type: 'start' | 'progress' | 'chapter_done' | 'log' | 'done' | 'error' | 'paused'
  bookId?: string
  chapterNo?: number
  phase?: string
  message: string
  /** 写到哪了：正在写第几章、一共几章、已经写完几章 */
  progress?: { current: number; total: number; done?: number; streamedChars?: number; wordsPerChapter?: number }
  data?: unknown
  at?: number
}

export interface GenerationResult {
  content: string
  model: string
  promptTokens: number
  completionTokens: number
  elapsedMs: number
}

export interface TestModelResult {
  ok: boolean
  message: string
  /** 测试时拉取到的模型能力（名字、思考档、最大输出） */
  models?: ModelAbilities[]
  latencyMs?: number
}

export interface WritingProgressRow {
  chapterNo: number
  title: string
  status: ChapterStatus
  wordCount: number
}
