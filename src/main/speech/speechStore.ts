/**
 * 朗读语音服务的配置：保存、读取、试听。
 * 密钥加密后存在书库的设置里；交给界面时只给"已填写 / 未填写"，不把密钥明文交给界面。
 */
import { encryptSecret, decryptSecret, maskSecret } from '../secrets'
import { settingsRepo } from '../db/repo'
import {
  SPEECH_VOICES,
  synthesizeSpeech,
  type SpeechProviderConfig,
  type SpeechProviderKind,
  type SpeechVoice
} from './speechService'

const KEY = 'speech_providers'
/** 目前使用哪一家在线语音；留空表示用 Windows 自带的语音 */
const ACTIVE_KEY = 'speech_active'

type StoredProvider = Omit<SpeechProviderConfig, 'apiKey' | 'apiKey2'> & { apiKey: string; apiKey2?: string }

function stored(): StoredProvider[] {
  const list = settingsRepo.get<StoredProvider[]>(KEY, [])
  return Array.isArray(list) ? list : []
}

/** 给界面看的配置：密钥只说明是否已填写，并显示打码后的前后几位 */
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

export function listSpeechProviders(): { active: SpeechProviderKind | ''; providers: SpeechProviderView[] } {  const providers = stored().map((p) => ({
    kind: p.kind,
    name: p.name,
    enabled: p.enabled,
    baseUrl: p.baseUrl,
    appId: p.appId || '',
    cluster: p.cluster || '',
    voice: p.voice,
    hasKey: !!decryptSecret(p.apiKey),
    hasKey2: !!p.apiKey2?.length && !!decryptSecret(p.apiKey2),
    keyHint: maskSecret(decryptSecret(p.apiKey)),
    key2Hint: maskSecret(decryptSecret(p.apiKey2 || ''))
  }))
  const savedActive = settingsRepo.get<string>(ACTIVE_KEY, '')
  const active: SpeechProviderKind | '' = SPEECH_VOICES.hasOwnProperty(savedActive) ? (savedActive as SpeechProviderKind) : ''
  return { active: providers.some((p) => p.kind === active && p.hasKey) ? active : '', providers }
}

/**
 * 保存一家语音服务的配置。
 * 密钥传空字符串表示"不修改，沿用已保存的"；传 'clear' 表示清除。
 */
export function saveSpeechProvider(input: Partial<SpeechProviderConfig> & { kind: SpeechProviderKind; apiKey?: string; apiKey2?: string }): void {
  const list = stored()
  const current = list.find((p) => p.kind === input.kind)
  const next: StoredProvider = {
    kind: input.kind,
    name: input.name ?? current?.name ?? '',
    enabled: input.enabled ?? current?.enabled ?? true,
    baseUrl: input.baseUrl ?? current?.baseUrl ?? '',
    appId: input.appId ?? current?.appId ?? '',
    cluster: input.cluster ?? current?.cluster ?? '',
    voice: input.voice ?? current?.voice ?? '',
    apiKey: mergeSecret(input.apiKey, current?.apiKey),
    apiKey2: mergeSecret(input.apiKey2, current?.apiKey2)
  }
  settingsRepo.set(KEY, [...list.filter((p) => p.kind !== input.kind), next])
}

function mergeSecret(incoming: string | undefined, existing: string | undefined): string {
  if (incoming === 'clear') return ''
  if (incoming === undefined || incoming === '') return existing || ''
  return encryptSecret(incoming)
}

export function setActiveSpeech(kind: SpeechProviderKind | ''): void {
  settingsRepo.set(ACTIVE_KEY, kind)
}

export function removeSpeechProvider(kind: SpeechProviderKind): void {
  settingsRepo.set(KEY, stored().filter((p) => p.kind !== kind))
  if (settingsRepo.get<string>(ACTIVE_KEY, '') === kind) settingsRepo.set(ACTIVE_KEY, '')
}

/** 取出一家服务的完整配置（含解密后的密钥）。只在主进程里使用 */
function fullConfig(kind: SpeechProviderKind): SpeechProviderConfig | null {
  const p = stored().find((x) => x.kind === kind)
  if (!p) return null
  return {
    kind: p.kind,
    name: p.name,
    enabled: p.enabled,
    baseUrl: p.baseUrl,
    appId: p.appId,
    cluster: p.cluster,
    voice: p.voice,
    apiKey: decryptSecret(p.apiKey),
    apiKey2: p.apiKey2 ? decryptSecret(p.apiKey2) : undefined
  }
}

/** 当前启用的在线语音；没有启用时返回 null（这时用 Windows 自带的语音） */
export function activeSpeechConfig(): SpeechProviderConfig | null {
  const active = settingsRepo.get<string>(ACTIVE_KEY, '')
  if (!active) return null
  const config = fullConfig(active as SpeechProviderKind)
  if (!config || !config.apiKey) return null
  return config
}

/** 列出某家服务的中文音色 */
export function speechVoices(kind: SpeechProviderKind): SpeechVoice[] {
  return SPEECH_VOICES[kind]
}

/** 用某家服务试听一句。密钥传空表示沿用已保存的。成功时返回可直接播放的音频 */
export async function testSpeech(
  kind: SpeechProviderKind,
  input: { apiKey?: string; apiKey2?: string; appId?: string; baseUrl?: string; voice?: string }
): Promise<{ ok: true; audio: string; mimeType: string } | { ok: false; message: string }> {
  const saved = fullConfig(kind)
  const apiKey = input.apiKey || saved?.apiKey || ''
  if (!apiKey) return { ok: false, message: '请先填写密钥' }
  const config: SpeechProviderConfig = {
    kind,
    name: '',
    enabled: true,
    baseUrl: input.baseUrl ?? saved?.baseUrl ?? '',
    appId: input.appId ?? saved?.appId ?? '',
    cluster: saved?.cluster,
    voice: input.voice ?? saved?.voice ?? SPEECH_VOICES[kind][0].id,
    apiKey,
    apiKey2: input.apiKey2 || saved?.apiKey2
  }
  try {
    const audio = await synthesizeSpeech(config, { text: '这是真人发音的朗读效果，你听听是否合适。', rate: 1, volume: 1 })
    if (!audio.data.length) return { ok: false, message: '语音服务没有返回声音' }
    return { ok: true, audio: Buffer.from(audio.data).toString('base64'), mimeType: audio.mimeType }
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }
}

/** 合成一句话。供朗读面板逐句调用 */
export async function synthesizeActive(text: string, rate: number, volume: number): Promise<{ data: Uint8Array; mimeType: string }> {
  const config = activeSpeechConfig()
  if (!config) throw new Error('没有启用在线语音')
  return synthesizeSpeech(config, { text, rate, volume })
}
