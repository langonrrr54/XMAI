/**
 * 在线语音（真人发音）：把一句话交给语音服务，取回一段音频。
 *
 * 支持：
 * - 微软（Azure 神经网络语音，晓晓、云希等）
 * - 腾讯云（语音合成）
 * - 火山引擎（豆包语音）
 * - OpenAI 兼容格式（很多语音服务和中转站都用这种格式）
 *
 * 每家接口的格式都不一样，这里把它们统一成同一个函数：给一句话，返回一段音频。
 * 密钥在主进程里使用，不会交给界面。
 */
import crypto from 'node:crypto'

export type SpeechProviderKind = 'microsoft' | 'tencent' | 'volcengine' | 'openai'

/** 一家语音服务的配置。密钥字段只在主进程里解出来用，不返回给界面 */
export interface SpeechProviderConfig {
  kind: SpeechProviderKind
  /** 给用户看的名字，例如"微软真人语音" */
  name: string
  enabled: boolean
  /** 服务的接口地址。留空用该服务的默认地址 */
  baseUrl: string
  /** 主密钥（API Key / Subscription Key / Access Token） */
  apiKey: string
  /** 第二个凭据：腾讯云的 SecretId、火山的 App Key、火山的 Access Key 时用到 */
  apiKey2?: string
  /** 阿里/火山的 App ID */
  appId?: string
  /** 火山的集群名，默认 volcano_tts */
  cluster?: string
  /** 选用的音色 */
  voice: string
}

export interface SpeechRequest {
  text: string
  /** 语速 0.5 ~ 2，1 为正常 */
  rate: number
  /** 音量 0 ~ 1 */
  volume: number
}

/** 取回的一段音频 */
export interface SpeechAudio {
  /** 音频内容 */
  data: Uint8Array
  /** 音频格式，例如 audio/mpeg */
  mimeType: string
}

/** 各家服务的中文音色。只列官方文档里写明适合朗读小说的 */
export interface SpeechVoice {
  /** 音色编号，提交给服务时用 */
  id: string
  /** 中文名 */
  label: string
  gender: 'female' | 'male'
}

export const SPEECH_VOICES: Record<SpeechProviderKind, SpeechVoice[]> = {
  microsoft: [
    { id: 'zh-CN-XiaoxiaoMultilingualNeural', label: '晓晓（女，自然）', gender: 'female' },
    { id: 'zh-CN-XiaoyiMultilingualNeural', label: '晓伊（女，温柔）', gender: 'female' },
    { id: 'zh-CN-YunxiNeural', label: '云希（男，阳光）', gender: 'male' },
    { id: 'zh-CN-YunyangNeural', label: '云扬（男，播音）', gender: 'male' },
    { id: 'zh-CN-YunjianNeural', label: '云健（男，沉稳）', gender: 'male' },
    { id: 'zh-CN-XiaochenMultilingualNeural', label: '晓辰（女）', gender: 'female' },
    { id: 'zh-CN-XiaohanMultilingualNeural', label: '晓涵（女）', gender: 'female' },
    { id: 'zh-CN-XiaomoMultilingualNeural', label: '晓墨（女）', gender: 'female' },
    { id: 'zh-CN-XiaoqiuMultilingualNeural', label: '晓秋（女）', gender: 'female' },
    { id: 'zh-CN-XiaoruiMultilingualNeural', label: '晓睿（女）', gender: 'female' },
    { id: 'zh-CN-XiaoshuangMultilingualNeural', label: '晓双（女，童声）', gender: 'female' },
    { id: 'zh-CN-XiaoxuanMultilingualNeural', label: '晓萱（女）', gender: 'female' },
    { id: 'zh-CN-XiaoyanMultilingualNeural', label: '晓颜（女）', gender: 'female' },
    { id: 'zh-CN-XiaoyouMultilingualNeural', label: '晓悠（女，童声）', gender: 'female' },
    { id: 'zh-CN-YunfengNeural', label: '云枫（男）', gender: 'male' },
    { id: 'zh-CN-YunhaoNeural', label: '云皓（男）', gender: 'male' },
    { id: 'zh-CN-YunyeNeural', label: '云野（男）', gender: 'male' },
    { id: 'zh-CN-YunzeNeural', label: '云泽（男）', gender: 'male' }
  ],
  tencent: [
    { id: '101001', label: '智瑜（女，情感）', gender: 'female' },
    { id: '101004', label: '智云（男，通用）', gender: 'male' },
    { id: '101011', label: '智燕（女，新闻）', gender: 'female' },
    { id: '101013', label: '智辉（男，新闻）', gender: 'male' },
    { id: '101021', label: '智瑞（男，新闻）', gender: 'male' },
    { id: '101026', label: '智希（女，通用）', gender: 'female' },
    { id: '101027', label: '智梅（女，通用）', gender: 'female' },
    { id: '101030', label: '智柯（男，通用）', gender: 'male' },
    { id: '101054', label: '智友（男，通用）', gender: 'male' },
    { id: '101055', label: '智付（女，通用）', gender: 'female' },
    { id: '501000', label: '智斌（男，阅读）', gender: 'male' },
    { id: '501002', label: '智菊（女，阅读）', gender: 'female' },
    { id: '501003', label: '智宇（男，阅读）', gender: 'male' }
  ],
  volcengine: [
    { id: 'BV701_streaming', label: '擎苍（男，旁白）', gender: 'male' },
    { id: 'BV701_V2_streaming', label: '擎苍 2.0（男，旁白）', gender: 'male' },
    { id: 'BV700_streaming', label: '灿灿（女，讲故事）', gender: 'female' },
    { id: 'BV700_V2_streaming', label: '灿灿 2.0（女）', gender: 'female' },
    { id: 'BV705_streaming', label: '炀炀（讲故事）', gender: 'male' },
    { id: 'BV001_streaming', label: '通用女声', gender: 'female' },
    { id: 'BV002_streaming', label: '通用男声', gender: 'male' },
    { id: 'BV102_streaming', label: '儒雅青年（男）', gender: 'male' },
    { id: 'BV104_streaming', label: '温柔淑女（女）', gender: 'female' },
    { id: 'BV107_streaming', label: '霸气青叔（男）', gender: 'male' },
    { id: 'BV115_streaming', label: '古风少御（女）', gender: 'female' },
    { id: 'BV119_streaming', label: '通用赘婿（男）', gender: 'male' },
    { id: 'BV406_streaming', label: '梓梓（女，超自然）', gender: 'female' }
  ],
  openai: [
    { id: 'alloy', label: 'Alloy（中性）', gender: 'female' },
    { id: 'echo', label: 'Echo（男）', gender: 'male' },
    { id: 'fable', label: 'Fable（中性）', gender: 'male' },
    { id: 'onyx', label: 'Onyx（男）', gender: 'male' },
    { id: 'nova', label: 'Nova（女）', gender: 'female' },
    { id: 'shimmer', label: 'Shimmer（女）', gender: 'female' }
  ]
}

export const SPEECH_PROVIDER_LABELS: Record<SpeechProviderKind, string> = {
  microsoft: '微软真人语音',
  tencent: '腾讯云语音',
  volcengine: '火山引擎语音',
  openai: 'OpenAI 兼容语音'
}

/** 每家服务需要填哪些内容（界面照此显示输入框） */
export const SPEECH_PROVIDER_FIELDS: Record<SpeechProviderKind, { apiKey: string; apiKey2?: string; appId?: string; baseUrl?: string }> = {
  microsoft: { apiKey: '密钥（Key）', baseUrl: '区域，例如 eastasia（留空用默认）' },
  tencent: { apiKey: 'SecretId', apiKey2: 'SecretKey' },
  volcengine: {
    apiKey: 'Access Token',
    apiKey2: 'Access Key',
    appId: 'App ID',
    baseUrl: '集群（留空用 volcano_tts）'
  },
  openai: { apiKey: 'API Key', baseUrl: '接口地址，例如 https://api.openai.com/v1' }
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

async function readError(res: Response): Promise<string> {
  const body = (await res.text().catch(() => '')).slice(0, 300)
  if (res.status === 401 || res.status === 403) return '密钥不对或没有权限，请检查密钥是否填写正确'
  if (res.status === 429) return '请求太频繁或额度已用完，请稍后再试'
  if (!res.ok) return `语音服务返回错误（${res.status}）${body ? '：' + body : ''}`
  return body ? '语音服务返回错误：' + body : '语音服务返回错误'
}

/** 腾讯云接口的签名（TC3-HMAC-SHA256）。导出供测试核对签名算法 */
export function tencentAuthorizationForTest(secretId: string, secretKey: string, payload: string, timestamp: number): string {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const service = 'tts'
  const host = 'tts.tencentcloudapi.com'
  const hashedPayload = crypto.createHash('sha256').update(payload).digest('hex')
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:textovoice\n`
  const signedHeaders = 'content-type;host;x-tc-action'
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`
  const credentialScope = `${date}/${service}/tc3_request`
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${crypto.createHash('sha256').update(canonicalRequest).digest('hex')}`
  const hmac = (key: Buffer | string, data: string): Buffer => crypto.createHmac('sha256', key).update(data).digest()
  const secretDate = hmac('TC3' + secretKey, date)
  const secretService = hmac(secretDate, service)
  const secretSigning = hmac(secretService, 'tc3_request')
  const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign).digest('hex')
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

/** 请求超时时间 */
const TIMEOUT_MS = 30000

async function request(url: string, init: RequestInit, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把一句话合成为音频。出错时抛出中文说明，界面直接显示给用户。
 */
export async function synthesizeSpeech(provider: SpeechProviderConfig, req: SpeechRequest): Promise<SpeechAudio> {
  const text = req.text.trim()
  if (!text) throw new Error('没有要朗读的内容')
  const rate = Math.min(2, Math.max(0.5, req.rate || 1))
  const volume = Math.min(1, Math.max(0, req.volume ?? 1))

  if (provider.kind === 'microsoft') {
    const region = (provider.baseUrl || 'eastasia').trim().replace(/\/+$/, '')
    const url = /^https?:\/\//i.test(region) ? `${region}/cognitiveservices/v1` : `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`
    // 语速和音量用百分比表示，微软要求在 -100% ~ 100%（音量 0% ~ 100%）之间
    const ratePercent = Math.round((rate - 1) * 100)
    const volumePercent = Math.round(Math.min(1, Math.max(0, volume)) * 100)
    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'><voice name='${xmlEscape(provider.voice || 'zh-CN-XiaoxiaoMultilingualNeural')}'><prosody rate='${ratePercent >= 0 ? '+' : ''}${ratePercent}%' volume='${volumePercent}%'>${xmlEscape(text)}</prosody></voice></speak>`
    const res = await request(
      url,
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': provider.apiKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
          'User-Agent': 'XiongMaoWriter'
        },
        body: ssml
      },
      20000
    )
    if (!res.ok) throw new Error(await readError(res))
    return { data: new Uint8Array(await res.arrayBuffer()), mimeType: 'audio/mpeg' }
  }

  if (provider.kind === 'tencent') {
    const host = 'tts.tencentcloudapi.com'
    const payload = JSON.stringify({
      Text: text.slice(0, 150),
      SessionId: crypto.randomUUID(),
      VoiceType: Number(provider.voice || 101001),
      // 腾讯云的语速范围是 -2 ~ 6（0 为正常），音量是 -10 ~ 10（0 为正常）
      Speed: Math.round((rate - 1) * 4),
      Volume: Math.round((volume - 1) * 10),
      Codec: 'mp3',
      SampleRate: 24000
    })
    const timestamp = Math.floor(Date.now() / 1000)
    const res = await request(`https://${host}/`, {
      method: 'POST',
      headers: {
        Authorization: tencentAuthorizationForTest(provider.apiKey, provider.apiKey2 || '', payload, timestamp),
        'Content-Type': 'application/json; charset=utf-8',
        Host: host,
        'X-TC-Action': 'TextToVoice',
        'X-TC-Version': '2019-08-23',
        'X-TC-Timestamp': String(timestamp)
      },
      body: payload
    })
    if (!res.ok) throw new Error(await readError(res))
    const json = (await res.json()) as { Response?: { Audio?: string; Error?: { Code?: string; Message?: string } } }
    if (!json.Response?.Audio) throw new Error(`腾讯云语音合成失败：${json.Response?.Error?.Message || '没有返回音频'}`)
    return { data: Buffer.from(json.Response.Audio, 'base64'), mimeType: 'audio/mpeg' }
  }

  if (provider.kind === 'volcengine') {
    const url = (provider.baseUrl || '').trim() || 'https://openspeech.bytedance.com/api/v1/tts'
    const payload = JSON.stringify({
      app: {
        appid: provider.appId || '',
        token: 'access_token',
        cluster: provider.cluster || 'volcano_tts'
      },
      user: { uid: 'xiongmao-writer' },
      audio: {
        voice_type: provider.voice || 'BV001_streaming',
        encoding: 'mp3',
        speed_ratio: rate
      },
      request: { reqid: crypto.randomUUID(), text, operation: 'query' }
    })
    const res = await request(url, {
      method: 'POST',
      headers: {
        // 火山引擎的格式：Bearer 和 token 之间用分号分隔（见官方文档"小模型 HTTP 非流式接口"）
        Authorization: `Bearer;${provider.apiKey}`
      },
      body: payload
    })
    if (!res.ok) throw new Error(await readError(res))
    const json = (await res.json()) as { code?: number; message?: string; data?: string }
    if (json.code !== 3000 || !json.data) throw new Error(`火山引擎语音合成失败：${json.message || 'code ' + json.code}`)
    return { data: Buffer.from(json.data, 'base64'), mimeType: 'audio/mpeg' }
  }

  // OpenAI 兼容格式：POST {接口地址}/audio/speech，返回音频内容
  const base = (provider.baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '')
  const res = await request(`${base}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: provider.appId || 'tts-1',
      input: text.slice(0, 4096),
      voice: provider.voice || 'alloy',
      response_format: 'mp3',
      ...(rate !== 1 ? { speed: rate } : {})
    })
  })
  if (!res.ok) throw new Error(await readError(res))
  return { data: new Uint8Array(await res.arrayBuffer()), mimeType: 'audio/mpeg' }
}
