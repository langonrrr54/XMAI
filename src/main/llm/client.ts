/**
 * OpenAI 兼容协议客户端（适配各大兼容服务与厂商）
 * 支持：流式输出、JSON 模式、失败重试、用量统计、Embedding、模型列表
 */
import type { GenerationResult, ModelAbilities, ModelSettings } from '@shared/types'
import { effortRoleOf, effortsDeclared, recommendedEffort } from '../../shared/effort'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatOptions {
  model?: string
  /** 按用途自动选择模型（planner / writer / summarizer / judge） */
  purpose?: keyof ModelSettings['models']
  temperature?: number
  json?: boolean
  signal?: AbortSignal
  onDelta?: (delta: string, full: string) => void
  timeoutMs?: number
  retries?: number
}

export class LlmError extends Error {
  status: number
  detail: string
  constructor(message: string, status = 0, detail = '') {
    super(message)
    this.name = 'LlmError'
    this.status = status
    this.detail = detail
  }
}

/**
 * 被限流时，模型服务说要等多久才能再发（毫秒）；没说时返回 0。
 * 有的服务会在回复里写明恢复时间（例如"最早 19:16:02 恢复"），或者用 Retry-After 头给秒数
 */
function retryAfterMs(status: number, headers: Headers, text: string): number {
  if (status !== 429) return 0
  const header = Number(headers.get('retry-after'))
  if (Number.isFinite(header) && header > 0) return header * 1000
  // 回复正文里的恢复时间：时间戳（秒或毫秒）或"时:分:秒"
  const stamp = /"reset_at"\s*:\s*(\d{10,13})/.exec(text)
  if (stamp) {
    const value = Number(stamp[1])
    const at = value < 1e12 ? value * 1000 : value
    return Math.max(0, at - Date.now())
  }
  const clock = /(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})/.exec(text)
  if (clock) {
    const at = new Date(Number(clock[1]), Number(clock[2]) - 1, Number(clock[3]), Number(clock[4]), Number(clock[5]), Number(clock[6])).getTime()
    return Math.max(0, at - Date.now())
  }
  return 0
}

/**
 * 出错后重试之前等多久（毫秒）。
 * 平时等 1 秒多，之后每次加倍。被限流、而且模型服务说明了恢复时间的：等到恢复时间再多等 3 秒
 *（最多等 10 分钟）。连续写几章容易碰到限流；按平时的节奏只等一两秒，几次重试都会撞在冷却期里，写作就中断了
 */
function pauseBeforeRetry(attempt: number, serviceSaysWaitMs: number): number {
  const usual = 1200 * Math.pow(2, attempt)
  if (serviceSaysWaitMs <= 0) return usual
  return Math.min(10 * 60_000, serviceSaysWaitMs + 3000)
}

export function normalizeBaseUrl(raw: string): string {
  let url = (raw || '').trim().replace(/\/+$/, '')
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  try {
    const u = new URL(url)
    if (u.pathname === '' || u.pathname === '/') u.pathname = '/v1'
    return u.toString().replace(/\/+$/, '')
  } catch {
    return url
  }
}

/** Anthropic 原生接口的地址与请求头（与 OpenAI 兼容接口不同） */
function anthropicHeaders(settings: ModelSettings): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': settings.apiKey,
    'anthropic-version': '2023-06-01',
    ...parseExtra(settings.extraHeaders)
  }
}

/** Anthropic 的地址不带 /v1 后缀语义：接口是 {base}/v1/messages */
function anthropicUrl(settings: ModelSettings, endpoint: string): string {
  let url = (settings.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  const u = new URL(url)
  // 用户可能填了 https://host 或 https://host/v1，统一去到根，再拼 /v1/messages
  u.pathname = u.pathname.replace(/\/v1$/, '')
  return `${u.toString().replace(/\/+$/, '')}/v1/${endpoint}`
}

/** OpenAI 格式的消息数组转成 Anthropic 格式：system 必须独立传 */
function toAnthropicMessages(messages: ChatMessage[]): { system: string; messages: { role: 'user' | 'assistant'; content: string }[] } {
  let system = ''
  const out: { role: 'user' | 'assistant'; content: string }[] = []
  for (const m of messages) {
    if (m.role === 'system') {
      system = system ? `${system}\n\n${m.content}` : m.content
    } else {
      out.push({ role: m.role, content: m.content })
    }
  }
  if (!out.length) out.push({ role: 'user', content: system || ' ' })
  return { system, messages: out }
}

/** 解析 Anthropic 非流式响应里的正文 */
function anthropicText(data: unknown): string {
  const d = data as { content?: { type: string; text?: string }[] }
  return (d.content || [])
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => b.text || '')
    .join('')
}

function parseExtra(headers: string): Record<string, string> {
  if (!headers?.trim()) return {}
  try {
    const obj = JSON.parse(headers)
    if (obj && typeof obj === 'object') {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(obj)) out[k] = String(v)
      return out
    }
  } catch {
    /* 忽略非法 JSON */
  }
  return {}
}

/** 是否「拉取过这个模型的能力」：能判断档位的前提是模型在列表里且它确实报过思考能力 */
function abilityKnown(ability: ModelAbilities | undefined): ability is ModelAbilities {
  return !!ability && ability.efforts.length > 0
}

/**
 * 模型服务不认发过去的思考档位时，退一步换一种写法。
 *
 * 有的模型能在档位之间调节，但模型列表里没有声明它有哪些档位；设置里这时给出的是常用档位（none、low、high……），
 * 用户选了哪一个就照发。各家对档位的叫法不完全一样，遇到不认的：
 * - "关闭思考"的写法各家不同（none 或 off）：换成另一个词再试一次
 * - 还不行就不带档位，让模型用它自己的默认档。不为一个档位名让写作中断
 *
 * 返回 true 表示已经换了写法，调用方应该重发；false 表示没法再退，按原来的错误处理
 */
function downgradeEffort(body: Record<string, unknown>, errorText: string, tried: { alias: boolean; dropped: boolean }): boolean {
  const effort = body.reasoning_effort
  if (typeof effort !== 'string' || !effort) return false
  // 只在错误确实和思考档位有关时才退：别的原因造成的 400（比如内容违规）不能被当成档位问题
  if (!/档|reasoning|effort|think/i.test(errorText)) return false
  if ((effort === 'none' || effort === 'off') && !tried.alias) {
    body.reasoning_effort = effort === 'none' ? 'off' : 'none'
    tried.alias = true
    return true
  }
  if (tried.dropped) return false
  delete body.reasoning_effort
  tried.dropped = true
  console.warn(`[llm] 模型不接受思考档位「${effort}」，改用模型自己的默认档`)
  return true
}

/** 这个模型上较轻的档位（出错重试时用）：模型说明了自己支持哪些档位时，取其中最轻的一档；否则用 low */
function lighterEffort(ability: ModelAbilities | undefined): string {
  if (effortsDeclared(ability)) return ['low', 'light', 'minimal'].find((level) => ability.efforts.includes(level)) || ''
  return 'low'
}

/**
 * 请求因为模型服务出错（限流、服务端错误）或者超时而要重试时，把思考档位调轻一档。
 *
 * 一次输出很长的请求（设定库、细纲）在高档位下更容易被模型服务拒绝，或者拖到超时。
 * 实测 glm-5.4 生成设定库：high 下报 502，low 下两分半完成。
 * 每个请求最多调轻一次；之后的重试按原来的规则进行
 */
function lowerEffortForRetry(body: Record<string, unknown>, ability: ModelAbilities | undefined, tried: { lowered: boolean }): void {
  const current = body.reasoning_effort
  if (tried.lowered || typeof current !== 'string' || !current) return
  const lighter = lighterEffort(ability)
  if (!lighter || lighter === current) return
  body.reasoning_effort = lighter
  tried.lowered = true
  console.warn(`[llm] 模型服务没有正常回应，重试时把思考档位从「${current}」调成「${lighter}」`)
}

/**
 * 这一格在设置里选的思考档位。
 * 档位是按「模型用途格子」存的（reasoningEfforts 的 key 是 default / planner / writer / summarizer / judge），
 * 一格设了不影响别的格子。某个用途没有单独设过（key 不存在）时：如果它用的就是默认模型
 * （比如写作模型留空，走默认模型），并且「默认模型」那格选了具体的档位，就沿用那一格的档位。
 * 其它情况返回空字符串，表示用「推荐」：由 recommendedEffort 按这个用途给出软件推荐的档位
 * （所以「默认模型」那格也是推荐时，每一格各用各的推荐档，比如写作 high、审校 low）
 */
function resolveEffort(settings: ModelSettings, model: string, purpose?: keyof ModelSettings['models']): string {
  const map = settings.reasoningEfforts || {}
  const role = effortRoleOf(purpose)
  if (Object.prototype.hasOwnProperty.call(map, role)) return map[role] || ''
  const defModel = settings.models?.default || ''
  if (role !== 'default' && model === defModel && map.default) return map.default
  return ''
}

function resolveModel(settings: ModelSettings, purpose?: keyof ModelSettings['models'], override?: string): string {
  if (override) return override
  if (purpose) {
    const m = settings.models?.[purpose]
    if (m) return m
  }
  return settings.models?.default || 'gpt-4o-mini'
}

function headers(settings: ModelSettings): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${settings.apiKey}`,
    ...parseExtra(settings.extraHeaders)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 从任意文本中提取第一个能解析成 JSON 的对象/数组（容错模型输出） */
export function extractJson<T = unknown>(text: string): T {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '')
  try {
    return JSON.parse(cleaned) as T
  } catch {
    /* 继续尝试括号匹配 */
  }
  // 模型偶尔在最前面写一段解释（里面也可能带括号），从第一个括号起配对会配错或配不满。
  // 所以每个 { / [ 起点都试一次括号配对并解析，返回第一个能解析成功的
  let candidates = 0
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start]
    if (open !== '{' && open !== '[') continue
    if (++candidates > 60) break
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === open) depth++
      else if (ch === close) {
        depth--
        if (depth === 0) {
          try {
            return JSON.parse(cleaned.slice(start, i + 1)) as T
          } catch {
            /* 这个起点不行，试下一个 */
          }
          break
        }
      }
    }
  }
  throw new LlmError('模型未返回合法 JSON', 0, text.slice(-500))
}

/** 非流式对话 */
export async function chat(
  settings: ModelSettings,
  messages: ChatMessage[],
  opts: ChatOptions = {}
): Promise<GenerationResult> {
  const base = normalizeBaseUrl(settings.baseUrl)
  if (!base) throw new LlmError('未配置 API 地址，请在设置中选择供应商或填写自定义地址')
  if (!settings.apiKey) throw new LlmError('未配置 API Key')

  const model = resolveModel(settings, opts.purpose as never, opts.model)
  const anthropic = settings.apiFormat === 'anthropic'
  // 这个模型的能力（最大输出多少、支持哪些思考档），从拉取模型列表时存下的记录里找
  const ability = (settings.modelAbilities || []).find((m) => m.id === model)
  /** 这次的思考强度：这一格选了具体档位就按选的；选的是「推荐」，就用软件为这个用途推荐的档位 */
  const effort = resolveEffort(settings, model, opts.purpose) || recommendedEffort(effortRoleOf(opts.purpose), ability)
  let url: string
  let reqHeaders: Record<string, string>
  let reqBody: Record<string, unknown>
  if (anthropic) {
    const { system, messages: msgs } = toAnthropicMessages(messages)
    url = anthropicUrl(settings, 'messages')
    reqHeaders = anthropicHeaders(settings)
    // Anthropic 的接口要求必须给 max_tokens：用模型服务报的最大输出；没报过时给一个大数
    reqBody = {
      model,
      system: system || undefined,
      messages: msgs,
      temperature: opts.temperature ?? settings.temperature ?? 0.85,
      max_tokens: ability?.maxOutputTokens || 32000,
      stream: false
    }
  } else {
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: opts.temperature ?? settings.temperature ?? 0.85,
      stream: false
    }
    // 输出上限用模型服务报的这个模型自己的最大输出（128000、64000……各模型不同）；
    // 没报过时不带，模型按它自己的默认输出
    if (ability?.maxOutputTokens) body.max_tokens = ability.maxOutputTokens
    if (opts.json) body.response_format = { type: 'json_object' }
    // 思考强度：设置里选了（并且这个模型支持这一档）就带上；没选就不传，模型按它自己的默认来。
    // 档名各模型不同（low/high/max、light/extra_high……），都是模型服务自己报的，所以选了什么就传什么。
    // 拉取过列表并且知道这个模型确实有档，但选的档不在里面（比如换过模型）时干脆不传，别拿旧档名去请求
    if (effort && (abilityKnown(ability) ? ability.efforts.includes(effort) : true)) body.reasoning_effort = effort
    url = `${base}/chat/completions`
    reqHeaders = headers(settings)
    reqBody = body
  }
  const body = reqBody

  const retries = opts.retries ?? 3
  let lastErr: unknown
  let timedOut = false
  const effortFallback = { alias: false, dropped: false, lowered: false }
  for (let attempt = 0; attempt < retries; attempt++) {
    const started = Date.now()
    const ctrl = new AbortController()
    // 等待时间随重试次数加长：第一次用设定的时间，之后每次翻倍。
    // 慢一点的模型做审校、摘要这类要通读整章的请求时，可能只比时限慢一点。
    // 如果每次都按同样的时限重试，三次都超时，等于白等十几分钟还得不到结果
    const baseTimeout = opts.timeoutMs ?? 300_000
    const timer = setTimeout(() => ctrl.abort(), baseTimeout * Math.pow(2, attempt))
    const onAbort = () => ctrl.abort()
    opts.signal?.addEventListener('abort', onAbort)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(body),
        signal: ctrl.signal
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        // 模型不认发过去的思考档位：换一种写法，或者不带档位重发（见 downgradeEffort）
        if (res.status === 400 && downgradeEffort(body as Record<string, unknown>, text, effortFallback)) continue
        const retryable = res.status === 429 || res.status >= 500
        if (retryable && attempt < retries - 1) {
          // 模型服务没有正常回应：重试前把思考档位调轻一档（见 lowerEffortForRetry）
          lowerEffortForRetry(body as Record<string, unknown>, ability, effortFallback)
          await sleep(pauseBeforeRetry(attempt, retryAfterMs(res.status, res.headers, text)))
          continue
        }
        const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 240)
        throw new LlmError(
          `模型请求失败 HTTP ${res.status}${snippet ? `：${snippet}` : ''}`,
          res.status,
          text.slice(0, 800)
        )
      }
      const data = (await res.json()) as
        | {
            choices?: { message?: { content?: string; reasoning_content?: string }[]; finish_reason?: string }
            usage?: { prompt_tokens?: number; completion_tokens?: number }
            model?: string
          }
        | { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; model?: string }
      if (anthropic) {
        const content = anthropicText(data)
        if (!content) throw new LlmError('模型返回空内容', 0, JSON.stringify(data).slice(0, 500))
        return {
          content,
          model: (data as { model?: string }).model || model,
          promptTokens: (data as { usage?: { input_tokens?: number } }).usage?.input_tokens || 0,
          completionTokens: (data as { usage?: { output_tokens?: number } }).usage?.output_tokens || 0,
          elapsedMs: Date.now() - started
        }
      }
      const choice = (data as { choices?: { message?: { content?: string; reasoning_content?: string }; finish_reason?: string }[] }).choices?.[0]
      const content = choice?.message?.content || ''
      if (!content) {
        // 模型只想了、没有回答（它的思考在另一个字段里，不进正文）
        const thought = !!choice?.message?.reasoning_content
        throw new LlmError(thought ? '模型只在思考，没有给出回答' : '模型返回空内容', 0, JSON.stringify(data).slice(0, 500))
      }
      return {
        content,
        model: (data as { model?: string }).model || model,
        promptTokens: (data as { usage?: { prompt_tokens?: number } }).usage?.prompt_tokens || 0,
        completionTokens: (data as { usage?: { completion_tokens?: number } }).usage?.completion_tokens || 0,
        elapsedMs: Date.now() - started
      }
    } catch (err) {
      lastErr = err
      if (ctrl.signal.aborted && !opts.signal?.aborted) timedOut = true
      if (err instanceof LlmError && err.status && err.status < 500 && err.status !== 429) throw err
      if (opts.signal?.aborted) throw new LlmError('已取消')
      if (attempt >= retries - 1) break
      // 等到超时：重试前把思考档位调轻一档（见 lowerEffortForRetry）
      if (timedOut) lowerEffortForRetry(body as Record<string, unknown>, ability, effortFallback)
      await sleep(1200 * Math.pow(2, attempt))
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }
  if (timedOut) {
    throw new LlmError(
      `模型请求超时（单次 ${Math.round((opts.timeoutMs ?? 300_000) / 1000)} 秒），请检查网络，或者换一个更快的模型`
    )
  }
  if (lastErr instanceof LlmError) throw lastErr
  throw new LlmError(`模型请求失败：${(lastErr as Error)?.message || '未知错误'}`)
}

/** 流式对话（含增量回调，最终返回完整结果） */
export async function chatStream(
  settings: ModelSettings,
  messages: ChatMessage[],
  opts: ChatOptions = {}
): Promise<GenerationResult> {
  const base = normalizeBaseUrl(settings.baseUrl)
  if (!base) throw new LlmError('未配置 API 地址，请在设置中选择供应商或填写自定义地址')
  if (!settings.apiKey) throw new LlmError('未配置 API Key')

  const model = resolveModel(settings, opts.purpose as never, opts.model)
  const anthropic = settings.apiFormat === 'anthropic'
  const started = Date.now()
  let full = ''
  let promptTokens = 0
  let completionTokens = 0
  let usedModel = model
  let lastErr: unknown = null
  let timedOut = false
  const retries = opts.retries ?? 3

  // 这个模型的能力（最大输出多少、支持哪些思考档），从拉取模型列表时存下的记录里找
  const ability = (settings.modelAbilities || []).find((m) => m.id === model)
  /** 这次的思考强度：这一格选了具体档位就按选的；选的是「推荐」，就用软件为这个用途推荐的档位 */
  const effort = resolveEffort(settings, model, opts.purpose) || recommendedEffort(effortRoleOf(opts.purpose), ability)

  let url: string
  let reqHeaders: Record<string, string>
  const body: Record<string, unknown> = {}
  if (anthropic) {
    const { system, messages: msgs } = toAnthropicMessages(messages)
    url = anthropicUrl(settings, 'messages')
    reqHeaders = anthropicHeaders(settings)
    body.model = model
    if (system) body.system = system
    body.messages = msgs
    body.temperature = opts.temperature ?? settings.temperature ?? 0.85
    // Anthropic 的接口要求必须给 max_tokens：用模型服务报的最大输出；没报过时给一个大数
    body.max_tokens = ability?.maxOutputTokens || 32000
    body.stream = true
  } else {
    url = `${base}/chat/completions`
    reqHeaders = headers(settings)
    body.model = model
    body.messages = messages
    body.temperature = opts.temperature ?? settings.temperature ?? 0.85
    body.stream = true
    body.stream_options = { include_usage: true }
    // 输出上限用模型服务报的这个模型自己的最大输出；没报过时不带（原因见 chat）
    if (ability?.maxOutputTokens) body.max_tokens = ability.maxOutputTokens
    if (opts.json) body.response_format = { type: 'json_object' }
    // 思考强度：设置里选了（并且这个模型支持这一档）就带上；没选就不传，模型按它自己的默认来
    if (effort && (abilityKnown(ability) ? ability.efforts.includes(effort) : true)) body.reasoning_effort = effort
  }

  const effortFallback = { alias: false, dropped: false, lowered: false }
  for (let attempt = 0; attempt < retries; attempt++) {
    const ctrl = new AbortController()
    // 和非流式请求一样：重试时等待时间翻倍。写正文超时后重试要从头再写一遍，更不该因为同样的时限再失败一次
    const timer = setTimeout(() => ctrl.abort(), (opts.timeoutMs ?? 600_000) * Math.pow(2, attempt))
    const onAbort = () => ctrl.abort()
    opts.signal?.addEventListener('abort', onAbort)

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(body),
        signal: ctrl.signal
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        // 模型不认发过去的思考档位：换一种写法，或者不带档位重发（见 downgradeEffort）
        if (res.status === 400 && downgradeEffort(body, text, effortFallback)) continue
        const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 240)
        const err = new LlmError(
          `模型请求失败 HTTP ${res.status}${snippet ? `：${snippet}` : ''}`,
          res.status,
          text.slice(0, 800)
        )
        if ((res.status === 429 || res.status >= 500) && attempt < retries - 1) {
          lastErr = err
          // 模型服务没有正常回应：重试前把思考档位调轻一档（见 lowerEffortForRetry）
          lowerEffortForRetry(body, ability, effortFallback)
          await sleep(pauseBeforeRetry(attempt, retryAfterMs(res.status, res.headers, text)))
          continue
        }
        throw err
      }
      if (!res.body) throw new LlmError('响应体为空')
      const reader = res.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      // 这一轮里模型有没有输出思考（有的模型先思考再回答，思考也算在输出上限里）
      let thought = false
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parts = buffer.split(/\r?\n\r?\n/)
        buffer = parts.pop() || ''
        for (const part of parts) {
          for (const line of part.split(/\r?\n/)) {
            const trimmed = line.trim()
            if (!trimmed.startsWith('data:')) continue
            const payload = trimmed.slice(5).trim()
            if (!payload || payload === '[DONE]') continue
            try {
              const json = JSON.parse(payload) as {
                // OpenAI 兼容格式
                choices?: { delta?: { content?: string; reasoning_content?: string } }[]
                // Anthropic 事件格式
                type?: string
                delta?: { text?: string }
                message?: { model?: string; usage?: { input_tokens?: number; output_tokens?: number } }
                // 两种格式的用量字段名不同，这里用并集类型
                usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number }
                model?: string
                error?: { message?: string }
              }
              if (json.error?.message) throw new LlmError(`服务返回错误：${json.error.message}`)
              if (anthropic) {
                if (json.type === 'content_block_delta' && json.delta?.text) {
                  full += json.delta.text
                  opts.onDelta?.(json.delta.text, full)
                }
                if (json.type === 'message_start' && json.message) {
                  if (json.message.model) usedModel = json.message.model
                  if (json.message.usage) {
                    promptTokens = json.message.usage.input_tokens || promptTokens
                    completionTokens = json.message.usage.output_tokens || completionTokens
                  }
                }
                if (json.type === 'message_delta' && json.usage) {
                  completionTokens = json.usage.output_tokens || completionTokens
                }
              } else {
                if (json.model) usedModel = json.model
                if (json.choices?.[0]?.delta?.reasoning_content) thought = true
                const delta = json.choices?.[0]?.delta?.content
                if (delta) {
                  full += delta
                  opts.onDelta?.(delta, full)
                }
                if (json.usage) {
                  promptTokens = json.usage.prompt_tokens || promptTokens
                  completionTokens = json.usage.completion_tokens || completionTokens
                }
              }
            } catch (e) {
              if (e instanceof LlmError) throw e
              /* 跳过无法解析的心跳行 */
            }
          }
        }
      }
      if (!full) {
        // 模型只想了、没有回答（它的思考在另一个字段里，不进正文）
        throw new LlmError(thought ? '模型只在思考，没有给出回答' : '模型返回空内容')
      }
      return {
        content: full,
        model: usedModel,
        promptTokens,
        completionTokens,
        elapsedMs: Date.now() - started
      }
    } catch (err) {
      lastErr = err
      if (ctrl.signal.aborted && !opts.signal?.aborted) timedOut = true
      if (opts.signal?.aborted) throw new LlmError('已取消')
      if (err instanceof LlmError && err.status && err.status < 500 && err.status !== 429) throw err
      // 已经收到部分内容时不自动重试，避免正文重复
      if (full.length > 0) {
        throw new LlmError(
          `网络连接中断，这一章只写了一部分（已收到 ${full.length} 字）。已写的内容已存为草稿，没有丢失：可以打开这一章接着写，或者重写本章`,
          0,
          String((err as Error)?.message || err)
        )
      }
      if (attempt >= retries - 1) break
      // 等到超时：重试前把思考档位调轻一档（见 lowerEffortForRetry）
      if (timedOut) lowerEffortForRetry(body as Record<string, unknown>, ability, effortFallback)
      await sleep(1200 * Math.pow(2, attempt))
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }

  if (timedOut) {
    throw new LlmError(
      `模型请求超时（单次 ${Math.round((opts.timeoutMs ?? 600_000) / 1000)} 秒），本章已安全中断，可重试`
    )
  }
  if (lastErr instanceof LlmError) throw lastErr
  throw new LlmError(`模型请求失败：${(lastErr as Error)?.message || '未知错误'}`)
}

/** 获取可用模型列表 */
/** 拉取可用模型列表：每个模型支持哪些思考档、最大输出多少，也从这里带回来 */
export async function listModels(settings: ModelSettings): Promise<ModelAbilities[]> {
  if (!settings.baseUrl) throw new LlmError('未配置 API 地址')
  let url: string
  let reqHeaders: Record<string, string>
  if (settings.apiFormat === 'anthropic') {
    url = anthropicUrl(settings, 'models')
    reqHeaders = anthropicHeaders(settings)
  } else {
    url = `${normalizeBaseUrl(settings.baseUrl)}/models`
    reqHeaders = headers(settings)
  }
  const res = await fetch(url, { headers: reqHeaders })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new LlmError(`获取模型列表失败 HTTP ${res.status}`, res.status, text.slice(0, 400))
  }
  const data = (await res.json()) as {
    // OpenAI 兼容：{ data: [...] }；每个模型可能带着自己的能力说明（思考档、最大输出）
    data?: Array<{ id?: string; max_output_tokens?: number; reasoning?: { efforts?: Array<string | { id?: string }>; default?: string }; supports_reasoning?: boolean }>
    // Anthropic：{ data: [{ id }] }，结构与 OpenAI 一致，这里只为清晰分开写
    models?: Array<{ id: string }>
  }
  const list: Array<{ id?: string; max_output_tokens?: number; reasoning?: { efforts?: Array<string | { id?: string }>; default?: string }; supports_reasoning?: boolean }> =
    data.data || data.models || []
  const out: ModelAbilities[] = []
  for (const m of list) {
    const id = String(m.id || '')
    if (!id) continue
    // 思考档的写法有两种：对象数组（每项有 id）或字符串数组
    const rawEfforts = m.reasoning?.efforts
    const efforts = (Array.isArray(rawEfforts) ? rawEfforts : [])
      .map((e) => (typeof e === 'string' ? e : String(e?.id || '')))
      .filter(Boolean)
    out.push({ id, maxOutputTokens: Number(m.max_output_tokens) || 0, efforts: m.supports_reasoning === false ? [] : efforts, defaultEffort: m.reasoning?.default || '', supportsReasoning: m.supports_reasoning !== false })
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** Embedding；服务端不支持时返回 null 由本地兜底 */
/** embedding 调用的结果：成功 / 为什么失败 */
export interface EmbedResult {
  vecs: Float32Array[] | null
  error: string
}

export async function embedDetailed(settings: ModelSettings, texts: string[]): Promise<EmbedResult> {
  const base = normalizeBaseUrl(settings.baseUrl)
  const model = settings.models?.embedding
  if (!base) return { vecs: null, error: '未配置 API 地址' }
  if (!settings.apiKey) return { vecs: null, error: '未配置 API Key' }
  if (!model) return { vecs: null, error: '未填写向量模型名' }
  try {
    const res = await fetch(`${base}/embeddings`, {
      method: 'POST',
      headers: headers(settings),
      body: JSON.stringify({ model, input: texts })
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      return { vecs: null, error: `HTTP ${res.status}：${body.replace(/\s+/g, ' ').slice(0, 160)}` }
    }
    const data = (await res.json()) as { data?: { embedding: number[]; index: number }[] }
    if (!data.data?.length) return { vecs: null, error: '服务返回空向量' }
    const sorted = [...data.data].sort((a, b) => a.index - b.index)
    const vecs = sorted.map((d) => Float32Array.from(d.embedding))
    if (vecs[0].length === 0) return { vecs: null, error: '向量维度为 0' }
    return { vecs, error: '' }
  } catch (err) {
    return { vecs: null, error: `请求失败：${(err as Error).message}` }
  }
}

export async function embed(settings: ModelSettings, texts: string[]): Promise<Float32Array[] | null> {
  const r = await embedDetailed(settings, texts)
  return r.vecs
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  // 中文约 1 字 ≈ 0.75 token；英文约 4 字符 ≈ 1 token
  const cjk = (text.match(/[一-鿿]/g) || []).length
  const rest = text.length - cjk
  return Math.ceil(cjk * 0.75 + rest / 4)
}
