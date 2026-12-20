/**
 * 正文朗读引擎（基于系统自带的语音合成，不联网，不需要额外安装）。
 *
 * 结构：段落 → 句子 两级队列。朗读时一次只把"一句"交给语音引擎，
 * 所以暂停、继续、停止、上一句、下一句都能立刻生效，长章节也不会卡顿。
 * 引擎不直接操作界面，只通过回调报告"现在读到哪一句"，由界面负责高亮和滚动。
 */

/** 一句话在正文中的位置 */
export interface SpokenSentence {
  /** 在正文中的起始字符下标 */
  start: number
  /** 结束字符下标（不含） */
  end: number
  text: string
  /** 属于第几段 */
  paragraph: number
}

export interface SpokenParagraph {
  start: number
  end: number
}

export type VoiceGender = 'female' | 'male'

export type NarratorStatus = 'idle' | 'playing' | 'paused'

/** 在线语音不依赖 Windows 中文语音。 */
export function canStartNarration(hasChineseVoice: boolean, onlineSpeechActive: boolean): boolean {
  return onlineSpeechActive || hasChineseVoice
}

export interface NarratorVoice {
  /** 系统里的语音名字，用它来指定用哪个声音 */
  name: string
  lang: string
  /** 给用户看的简短名字 */
  label: string
  gender: VoiceGender
}

export interface NarratorSettings {
  rate: number
  volume: number
  pitch: number
  voiceName: string
  /** 一章读完后自动读下一章 */
  autoNext: boolean
}

export const DEFAULT_NARRATOR_SETTINGS: NarratorSettings = { rate: 1, volume: 1, pitch: 1, voiceName: '', autoNext: false }

export const RATE_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2]
export const RATE_LABEL = ['0.5×', '0.75×', '1×', '1.25×', '1.5×', '2×']

export interface NarratorCallbacks {
  /** 开始读某一句 */
  onSentence?: (sentence: SpokenSentence, index: number) => void
  /** 播放状态变化 */
  onStatus?: (status: NarratorStatus) => void
  /** 当前这一章读完了（是否接着读下一章由界面决定） */
  onChapterEnded?: () => void
  /** 系统没有可用的中文语音，或者语音引擎出错 */
  onError?: (message: string) => void
}

const NO_VOICE_MESSAGE = '这台电脑没有可用的中文语音。请在 Windows 的"设置 → 时间和语言 → 语音"里安装中文语音后再试。'
const ENGINE_ERROR_MESSAGE = '语音引擎出了问题，已停止朗读。可以重新点击播放，或者在 Windows 的"设置 → 时间和语言 → 语音"里检查语音是否正常。'

/** 句子结束的标点，以及换行。标点后面紧跟的引号、括号属于这一句（中文引号和英文直引号都算） */
const SENTENCE_END = /[。！？!?…]+[”’」』）)"']*|\r?\n+/g

/**
 * 把正文切成段落，再把每段切成句子，并记录它们在正文中的位置。
 * 正文里的每个字符都会落在某一句里（包括空行），按句渲染出来和原文完全一致。
 * 一个段落 = 它的正文 + 紧跟其后的换行；连续的空行各自算一个空段落。
 */
export function splitText(text: string): { sentences: SpokenSentence[]; paragraphs: SpokenParagraph[] } {
  const sentences: SpokenSentence[] = []
  const paragraphs: SpokenParagraph[] = []
  let start = 0
  let paragraph = 0
  for (const match of text.matchAll(SENTENCE_END)) {
    const end = match.index! + match[0].length
    sentences.push({ start, end, text: text.slice(start, end), paragraph })
    start = end
    if (/^[\r\n]/.test(match[0])) {
      paragraphs.push({ start: paragraphs.length ? paragraphs[paragraphs.length - 1].end : 0, end })
      paragraph++
    }
  }
  if (start < text.length) sentences.push({ start, end: text.length, text: text.slice(start), paragraph })
  if (paragraphs.length && paragraphs[paragraphs.length - 1].end < text.length) paragraphs.push({ start: paragraphs[paragraphs.length - 1].end, end: text.length })
  else if (!paragraphs.length && text.length) paragraphs.push({ start: 0, end: text.length })
  return { sentences, paragraphs }
}

/** 一小段至少多少个字：到了这个长度之后的第一个逗号处断开 */
const PIECE_MIN_CHARS = 12
/** 一小段最多多少个字 */
const PIECE_MAX_CHARS = 22

/**
 * 把一句话拆成适合交给语音引擎的小段：句子短就整句读，句子长就在逗号、分号处拆开。
 * 每个字符都保留，拼起来和原句完全一样，朗读内容不变。
 */
export function splitForSpeech(text: string): string[] {
  const clean = text.trim()
  if (!clean) return []
  if (clean.length <= PIECE_MAX_CHARS) return [clean]
  const pieces: string[] = []
  let start = 0
  // 在逗号、顿号、分号、冒号后面断开（包括紧跟的引号）：这一小段够了就断
  for (const match of clean.matchAll(/[，、；：,;:]+[”’」』"']*/g)) {
    const end = match.index! + match[0].length
    if (end - start >= PIECE_MIN_CHARS) {
      pieces.push(clean.slice(start, end))
      start = end
    }
  }
  if (start < clean.length) pieces.push(clean.slice(start))
  // 最后一段特别短时并到前一段，避免读出孤零零的一两个字
  if (pieces.length > 1 && pieces[pieces.length - 1].length < 6) {
    const last = pieces.pop()!
    pieces[pieces.length - 1] += last
  }
  return pieces
}

function shortName(name: string): string {
  const m = /^Microsoft\s+(.+?)\s*-\s*/i.exec(name)
  return (m ? m[1] : name).trim()
}

const KNOWN_NAMES: { key: RegExp; label: string; gender: VoiceGender }[] = [
  { key: /huihui/i, label: '慧慧', gender: 'female' },
  { key: /yaoyao/i, label: '瑶瑶', gender: 'female' },
  { key: /xiaoxiao/i, label: '晓晓', gender: 'female' },
  { key: /xiaoyi/i, label: '晓伊', gender: 'female' },
  { key: /kangkang/i, label: '康康', gender: 'male' },
  { key: /yunyang/i, label: '云扬', gender: 'male' },
  { key: /yunxi/i, label: '云希', gender: 'male' },
  { key: /yunjian/i, label: '云健', gender: 'male' },
  { key: /danny/i, label: 'Danny', gender: 'male' },
  { key: /guy/i, label: 'Guy', gender: 'male' }
]

/** 列出这台电脑上所有可用的中文语音 */
export function listNarratorVoices(): NarratorVoice[] {
  const voices = window.speechSynthesis.getVoices().filter((v) => /^zh/i.test(v.lang))
  return voices.map((v) => {
    const known = KNOWN_NAMES.find((k) => k.key.test(v.name))
    const gender: VoiceGender = known ? known.gender : 'female'
    return { name: v.name, lang: v.lang, label: `${known ? known.label : shortName(v.name)}（${gender === 'male' ? '男' : '女'}）`, gender }
  })
}

/** 朗读设置存在这里，软件重启后保留 */
const SETTINGS_KEY = 'xm.narrator.settings'

export function loadNarratorSettings(): NarratorSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY)
    if (!raw) return { ...DEFAULT_NARRATOR_SETTINGS }
    const saved = JSON.parse(raw) as Partial<NarratorSettings>
    return {
      rate: RATE_STEPS.includes(saved.rate as never) ? (saved.rate as number) : DEFAULT_NARRATOR_SETTINGS.rate,
      volume: typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 1 ? saved.volume : 1,
      pitch: typeof saved.pitch === 'number' && saved.pitch >= 0.5 && saved.pitch <= 2 ? saved.pitch : 1,
      voiceName: typeof saved.voiceName === 'string' ? saved.voiceName : '',
      autoNext: saved.autoNext === true
    }
  } catch {
    return { ...DEFAULT_NARRATOR_SETTINGS }
  }
}

export function saveNarratorSettings(settings: NarratorSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    /* 存不了也不影响朗读 */
  }
}

export class Narrator {
  /** 需要朗读的句子（不含纯空行） */
  private sentences: SpokenSentence[] = []
  private index = 0
  private status: NarratorStatus = 'idle'
  private settings: NarratorSettings = { ...DEFAULT_NARRATOR_SETTINGS }
  private callbacks: NarratorCallbacks = {}
  /** 每次播放/停止都加一，用来丢弃过期的回调 */
  private token = 0
  private wasPaused = false
  private watchdog: number | null = null
  /** 已播放的时间（毫秒），暂停时累加，用于显示"已播放时长" */
  private elapsedMs = 0
  private startedAt = 0
  /** 连续朗读失败的句子数；有一句读成功就清零 */
  private failureCount = 0
  /** 每交给系统一句就加一：用来识别"这一句是不是已经被跳过或替换掉了" */
  private attempt = 0
  /** 是否用在线语音（真人发音）。关闭时用 Windows 自带的语音 */
  private online = false
  /** 在线语音正在播放的音频 */
  private audio: HTMLAudioElement | null = null
  private audioUrl = ''
  /** 取回一句话的在线语音音频。由界面在启用在线语音时提供 */
  private synthesizer: ((text: string, rate: number, volume: number) => Promise<{ audio: string; mimeType: string }>) | null = null

  /**
   * 切换声音来源。
   * synthesizer 为 null 时用 Windows 自带的语音；传入函数时用在线语音，逐句合成播放。
   */
  useOnlineSpeech(synthesizer: ((text: string, rate: number, volume: number) => Promise<{ audio: string; mimeType: string }>) | null): void {
    if (this.synthesizer === synthesizer) return
    const wasPlaying = this.status === 'playing'
    const wasPaused = this.status === 'paused'
    const at = this.index
    this.synthesizer = synthesizer
    this.online = !!synthesizer
    if (!wasPlaying && !wasPaused) return
    // 正在朗读时切换：从当前这一句用新的声音重读
    this.stopAudio()
    try {
      if (wasPaused) window.speechSynthesis.resume()
      window.speechSynthesis.cancel()
    } catch {
      /* 忽略 */
    }
    this.wasPaused = false
    this.index = at
    if (wasPaused) this.dropCurrent()
    else this.speakSentence(this.index)
  }

  /** 停掉在线语音正在播放的音频 */
  private stopAudio(): void {
    const audio = this.audio
    this.audio = null
    if (audio) {
      audio.onended = null
      audio.onerror = null
      try {
        audio.pause()
        audio.src = ''
      } catch {
        /* 忽略 */
      }
    }
    if (this.audioUrl) {
      URL.revokeObjectURL(this.audioUrl)
      this.audioUrl = ''
    }
  }

  /** 系统语音列表是异步加载的，需要等它就绪 */
  static async waitForVoices(timeoutMs = 3000): Promise<boolean> {
    if (window.speechSynthesis.getVoices().length) return true
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve(window.speechSynthesis.getVoices().length > 0)
      }
      window.speechSynthesis.addEventListener('voiceschanged', finish, { once: true })
      setTimeout(finish, timeoutMs)
    })
  }

  static hasChineseVoice(): boolean {
    return window.speechSynthesis.getVoices().some((v) => /^zh/i.test(v.lang))
  }

  constructor(settings?: NarratorSettings) {
    if (settings) this.settings = { ...settings }
  }

  get currentStatus(): NarratorStatus {
    return this.status
  }

  get currentIndex(): number {
    return this.index
  }

  get total(): number {
    return this.sentences.length
  }

  /** 已播放的时间（毫秒） */
  get elapsed(): number {
    if (this.status !== 'playing') return this.elapsedMs
    return this.elapsedMs + (Date.now() - this.startedAt)
  }

  applySettings(settings: Partial<NarratorSettings>): void {
    this.settings = { ...this.settings, ...settings }
    saveNarratorSettings(this.settings)
    // 正在朗读时改了语速、音量、音调或声音：从当前这一句重新读，新设置立刻生效
    if (this.status === 'playing') this.restartCurrent()
    // 暂停中改了设置：系统里还留着按旧设置读的那一句，清掉它，继续时按新设置读
    else if (this.status === 'paused') this.dropCurrent()
  }

  /** 暂停中跳句或改设置后：清掉系统里残留的旧句子，保持暂停，继续时从当前位置读 */
  private dropCurrent(): void {
    this.clearWatchdog()
    this.stopAudio()
    try {
      window.speechSynthesis.cancel()
    } catch {
      /* 忽略 */
    }
    this.wasPaused = false
  }

  /**
   * 取消系统里正在读（或暂停着）的那一句，再读当前这一句。
   * 直接再调用 speak 是不行的：系统不会打断旧句子，只会把新句子排在后面。
   */
  private restartCurrent(): void {
    this.clearWatchdog()
    this.stopAudio()
    try {
      window.speechSynthesis.cancel()
    } catch {
      /* 忽略 */
    }
    this.speakSentence(this.index)
  }

  /** 当前这一章的句子列表 */
  load(text: string): SpokenSentence[] {
    this.stop()
    this.sentences = splitText(text).sentences.filter((s) => s.text.trim())
    this.index = 0
    return this.sentences
  }

  /** 从指定的句子开始朗读（默认从头） */
  play(sentences: SpokenSentence[], from = 0, callbacks: NarratorCallbacks = {}): void {
    this.stop()
    this.callbacks = callbacks
    this.sentences = sentences
    this.elapsedMs = 0
    this.index = Math.max(0, Math.min(from, Math.max(0, sentences.length - 1)))
    if (!sentences.length) {
      callbacks.onChapterEnded?.()
      return
    }
    this.setStatus('playing')
    this.speakCurrent()
  }

  resume(): void {
    if (this.status !== 'paused') return
    // 在线语音：暂停时保留着这句的音频，直接接着播
    if (this.online) {
      this.wasPaused = false
      this.setStatus('playing')
      if (this.audio && this.audio.paused && !this.audio.ended) {
        this.audio.play().catch(() => this.speakSentence(this.index))
        return
      }
      this.speakSentence(this.index)
      return
    }
    // Windows 自带语音：暂停时已经把当前这句取消了，继续时从这句的开头重读
    this.wasPaused = false
    this.setStatus('playing')
    this.speakSentence(this.index)
  }

  pause(): void {
    if (this.status !== 'playing') return
    this.elapsedMs += Date.now() - this.startedAt
    this.clearWatchdog()
    this.setStatus('paused')
    // 在线语音：暂停正在播放的音频，继续时从暂停的位置接着播
    if (this.online) {
      this.wasPaused = true
      try {
        this.audio?.pause()
      } catch {
        /* 忽略 */
      }
      return
    }
    // Windows 自带语音的"暂停"要等手里那一小段播完才安静，听起来像没停住。
    // 改成直接取消当前这句：声音立刻停下，继续时从这句的开头重读
    this.wasPaused = false
    try {
      window.speechSynthesis.cancel()
    } catch {
      /* 忽略 */
    }
  }

  /** 停止并清空队列。调用后不会再有任何声音 */
  stop(): void {
    this.token++
    this.clearWatchdog()
    this.stopAudio()
    this.status = 'idle'
    this.index = 0
    this.elapsedMs = 0
    this.callbacks = {}
    try {
      // 处于暂停状态时直接取消，有些系统会残留"已暂停"的语音；先恢复再取消才能清空
      if (this.wasPaused) window.speechSynthesis.resume()
      window.speechSynthesis.cancel()
    } catch {
      /* 忽略 */
    }
    this.wasPaused = false
  }

  /** 跳到第几句。正在朗读时从那一句接着读；暂停时只移动位置，继续时从那一句开始 */
  seek(index: number): void {
    const next = Math.max(0, Math.min(index, Math.max(0, this.sentences.length - 1)))
    if (next === this.index && this.status !== 'idle') return
    this.index = next
    // 系统语音引擎不会打断正在读的句子：不先取消的话，新句子会排在旧句子后面，
    // 结果旧句子照样读完，新句子还要再读一遍。所以跳句时一律先取消。
    if (this.status === 'playing') this.restartCurrent()
    else if (this.status === 'paused') this.dropCurrent()
  }

  next(): void {
    this.seek(this.index + 1)
  }

  previous(): void {
    this.seek(this.index - 1)
  }

  /** 跳到下一段的第一句 */
  nextParagraph(): void {
    const current = this.sentences[this.index]
    const target = this.sentences.findIndex((s) => s.paragraph > (current?.paragraph ?? -1))
    this.seek(target === -1 ? this.sentences.length - 1 : target)
  }

  previousParagraph(): void {
    const current = this.sentences[this.index]
    const target = this.sentences[this.index]?.paragraph
    if (target === undefined) return
    const first = this.sentences.findIndex((s) => s.paragraph === target)
    // 已经在这一段的第一句：退到上一段的第一句
    this.seek(first !== -1 && first < this.index ? first : this.sentences.findIndex((s) => s.paragraph === target - 1))
  }

  /** 窗口重新可见时调用：系统在后台可能把语音停住了，这里让它接着读下去 */
  nudge(): void {
    if (this.status !== 'playing') return
    if (this.online) return
    try {
      window.speechSynthesis.resume()
    } catch {
      /* 忽略 */
    }
    if (!window.speechSynthesis.speaking && !window.speechSynthesis.pending) this.speakCurrent()
  }

  private setStatus(status: NarratorStatus): void {
    this.status = status
    if (status === 'playing') this.startedAt = Date.now()
    this.callbacks.onStatus?.(status)
  }

  private speakCurrent(): void {
    this.speakSentence(this.index)
  }

  private speakSentence(index: number): void {
    const sentence = this.sentences[index]
    const token = this.token
    if (!sentence) {
      this.finishChapter()
      return
    }
    this.index = index
    // 每一句有自己的编号：跳句、改设置后，旧句子晚到的"读完了/读错了"事件就不再生效
    const attempt = ++this.attempt
    const isCurrent = (): boolean => token === this.token && attempt === this.attempt
    if (this.online && this.synthesizer) {
      this.speakOnline(sentence, index, isCurrent)
      return
    }
    const voice = this.pickVoice()
    if (!voice) {
      const notify = this.callbacks.onError
      this.stop()
      notify?.(NO_VOICE_MESSAGE)
      return
    }
    // 小说里一句话常常有四五十字，要读十几秒；Windows 语音引擎暂停时要把手里那一小段播完才安静，
    // 所以句子长的时候在逗号、分号处拆成几小段依次读。对界面来说它仍然是"一句"，高亮不变
    this.speakPieces(sentence, index, isCurrent, voice)
  }

  private speakPieces(sentence: SpokenSentence, index: number, isCurrent: () => boolean, voice: SpeechSynthesisVoice): void {
    const pieces = splitForSpeech(sentence.text)
    let piece = 0
    const readNext = (): void => {
      if (!isCurrent()) return
      if (piece >= pieces.length) {
        this.clearWatchdog()
        // 句子之间留一点停顿，听感更自然
        window.setTimeout(() => {
          if (!isCurrent()) return
          this.speakSentence(index + 1)
        }, 120)
        return
      }
      const text = pieces[piece]
      const first = piece === 0
      piece++
      const utterance = new SpeechSynthesisUtterance(text)
      utterance.voice = voice
      utterance.lang = voice.lang
      utterance.rate = this.settings.rate
      utterance.volume = this.settings.volume
      utterance.pitch = this.settings.pitch
      utterance.onstart = (): void => {
        if (!isCurrent()) return
        this.startedAt = Date.now()
        this.failureCount = 0
        // 这一整句开始读的时候才高亮它
        if (first) this.callbacks.onSentence?.(sentence, index)
        this.armWatchdog(this.token, index, text.length, readNext)
      }
      utterance.onend = (): void => {
        if (!isCurrent()) return
        readNext()
      }
      utterance.onerror = (event): void => {
        if (!isCurrent()) return
        this.clearWatchdog()
        // 被取消（暂停、停止、跳句）不算错误
        if (event.error === 'canceled' || event.error === 'interrupted') return
        // 偶尔一小段读不出来就跳过，避免整章卡住；但连续出错说明语音引擎出了问题，
        // 这时停止朗读并告诉用户，而不是把整章悄悄跳完
        this.failureCount++
        if (this.failureCount >= 3) {
          const notify = this.callbacks.onError
          this.stop()
          notify?.(ENGINE_ERROR_MESSAGE)
          return
        }
        readNext()
      }
      try {
        window.speechSynthesis.speak(utterance)
      } catch {
        const notify = this.callbacks.onError
        this.stop()
        notify?.(ENGINE_ERROR_MESSAGE)
      }
    }
    readNext()
  }
  /**
   * 在线语音读一句：先把这句话合成音频，再播放；播完接着读下一句。
   * 取回音频需要一点时间，所以这一句开始播放时才报告"读到这一句"。
   */
  private speakOnline(sentence: SpokenSentence, index: number, isCurrent: () => boolean): void {
    const finish = (): void => {
      if (!isCurrent()) return
      // 句子之间留一点停顿，听感更自然
      window.setTimeout(() => {
        if (!isCurrent()) return
        this.speakSentence(index + 1)
      }, 120)
    }
    const fail = (message: string): void => {
      if (!isCurrent()) return
      this.failureCount++
      if (this.failureCount >= 3) {
        const notify = this.callbacks.onError
        this.stop()
        notify?.(message)
        return
      }
      this.speakSentence(index + 1)
    }
    this.synthesizer!(sentence.text, this.settings.rate, this.settings.volume)
      .then((result) => {
        if (!isCurrent()) return
        const bytes = Uint8Array.from(atob(result.audio), (c) => c.charCodeAt(0))
        const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }))
        const audio = new Audio(url)
        this.stopAudio()
        this.audio = audio
        this.audioUrl = url
        audio.volume = this.settings.volume
        audio.onplaying = (): void => {
          if (!isCurrent()) return
          this.startedAt = Date.now()
          this.failureCount = 0
          this.callbacks.onSentence?.(sentence, index)
        }
        audio.onended = (): void => {
          if (this.audio !== audio) return
          this.stopAudio()
          finish()
        }
        audio.onerror = (): void => {
          if (this.audio !== audio) return
          this.stopAudio()
          fail('在线语音播放失败，已跳过这一句。')
        }
        // 用户点停止或跳句时，这句音频已经作废
        if (this.status !== 'playing') {
          this.stopAudio()
          return
        }
        audio.play().catch(() => fail('在线语音播放失败，已跳过这一句。'))
      })
      .catch((err: unknown) => {
        fail(`在线语音读取失败：${(err as Error)?.message || '网络异常'}`)
      })
  }

  private pickVoice(): SpeechSynthesisVoice | undefined {
    const chinese = window.speechSynthesis.getVoices().filter((v) => /^zh/i.test(v.lang))
    // 选过的声音如果已经不存在（比如被卸载了），退回到默认声音
    const wanted = this.settings.voiceName && chinese.some((v) => v.name === this.settings.voiceName) ? this.settings.voiceName : ''
    if (wanted) return chinese.find((v) => v.name === wanted)
    return chinese.find((v) => /huihui/i.test(v.name)) || chinese[0]
  }

  /**
   * 看门狗：Chromium 的语音合成在长时间连续朗读时，偶尔会停住不念也不报错。
   * 按句子长度估算最长的朗读时间，超时还没有念完就取消这一句、接着读下一句。
   */
  private armWatchdog(token: number, index: number, chars: number, onStuck?: () => void): void {
    this.clearWatchdog()
    const longest = Math.max(8000, Math.round((chars / 2 / this.settings.rate) * 1000) + 6000)
    this.watchdog = window.setTimeout(() => {
      if (token !== this.token || this.status !== 'playing') return
      try {
        window.speechSynthesis.cancel()
      } catch {
        /* 忽略 */
      }
      // 指定了超时后的动作就执行它（比如接着读这句的下一小段），否则跳到下一句
      if (onStuck) onStuck()
      else this.speakSentence(index + 1)
    }, longest)
  }

  private clearWatchdog(): void {
    if (this.watchdog !== null) {
      window.clearTimeout(this.watchdog)
      this.watchdog = null
    }
  }

  private finishChapter(): void {
    this.token++
    this.clearWatchdog()
    this.stopAudio()
    this.elapsedMs = 0
    this.status = 'idle'
    this.callbacks.onStatus?.('idle')
    this.callbacks.onChapterEnded?.()
  }
}
