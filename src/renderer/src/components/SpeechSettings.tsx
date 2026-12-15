/**
 * 朗读语音的设置：选择用哪一种声音来源，配置在线语音服务（真人发音）。
 * 在线语音需要用户自己申请服务的密钥；密钥加密保存，界面只显示是否已填写。
 */
import { useEffect, useRef, useState } from 'react'
import { Check, Loader2, Play, Square, Volume2 } from 'lucide-react'
import type { SpeechProviderInput, SpeechProviderKind } from '@shared/api'
import { useApp } from '../store/useApp'

/** 每家服务需要填写的内容 */
const PROVIDERS: { kind: SpeechProviderKind; label: string; needs: { apiKey: string; apiKey2?: string; appId?: string; baseUrl?: string }; help: string }[] = [
  {
    kind: 'microsoft',
    label: '微软真人语音',
    needs: { apiKey: '密钥（Key）', baseUrl: '区域' },
    help: '在 Azure 创建"语音服务"后，在"密钥和终结点"里能看到密钥和区域。新用户有免费额度。'
  },
  {
    kind: 'volcengine',
    label: '火山引擎语音（豆包）',
    needs: { apiKey: 'Access Token', appId: 'App ID', baseUrl: '集群' },
    help: '在火山引擎控制台开通"语音合成"，在应用详情里能看到 App ID 和 Access Token。'
  },
  {
    kind: 'tencent',
    label: '腾讯云语音',
    needs: { apiKey: 'SecretId', apiKey2: 'SecretKey' },
    help: '在腾讯云控制台开通"语音合成"，在"访问管理 → API 密钥管理"里能看到 SecretId 和 SecretKey。'
  },
  {
    kind: 'openai',
    label: 'OpenAI 兼容语音',
    needs: { apiKey: 'API Key', baseUrl: '接口地址', appId: '模型名称' },
    help: '适用于 OpenAI 以及所有兼容 /audio/speech 接口的语音服务。'
  }
]

type ProviderView = Awaited<ReturnType<typeof window.api.speech.list>>['providers'][number]
type Voice = { id: string; label: string; gender: 'female' | 'male' }

export default function SpeechSettings(): React.ReactNode {
  const toast = useApp((s) => s.toast)
  const [active, setActive] = useState<SpeechProviderKind | '' | null>(null)
  const [saved, setSaved] = useState<ProviderView[]>([])
  /** 正在编辑哪一家 */
  const [editing, setEditing] = useState<SpeechProviderKind>('microsoft')
  const [apiKey, setApiKey] = useState('')
  const [apiKey2, setApiKey2] = useState('')
  const [appId, setAppId] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [voice, setVoice] = useState('')
  const [voices, setVoices] = useState<Voice[]>([])
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const [previewing, setPreviewing] = useState(false)

  const refresh = async (): Promise<void> => {
    const result = await window.api.speech.list()
    setActive(result.active)
    setSaved(result.providers)
  }
  useEffect(() => {
    void refresh().catch(() => {
      /* 还没有配置时列表为空 */
    })
  }, [])

  // 从朗读面板点了"去接入"某一家：打开设置页时直接显示这一家的填写表单
  useEffect(() => {
    try {
      const wanted = window.localStorage.getItem('xm.speech.setup')
      if (!wanted) return
      window.localStorage.removeItem('xm.speech.setup')
      if (PROVIDERS.some((p) => p.kind === wanted)) setEditing(wanted as SpeechProviderKind)
    } catch {
      /* 读不到就显示默认的那一家 */
    }
  }, [])

  // 切换到某一家时，把已保存的内容填进表单（密钥不回填，只提示已保存）
  useEffect(() => {
    const current = saved.find((p) => p.kind === editing)
    setApiKey('')
    setApiKey2('')
    setAppId(current?.appId || '')
    setBaseUrl(current?.baseUrl || '')
    setVoice(current?.voice || '')
    setMessage(null)
    void window.api.speech
      .voices(editing)
      .then((list) => {
        setVoices(list)
        setVoice((v) => v || list[0]?.id || '')
      })
      .catch(() => setVoices([]))
  }, [editing, saved])

  const provider = PROVIDERS.find((p) => p.kind === editing)!
  const current = saved.find((p) => p.kind === editing)

  /** 保存这一家的配置，并把启用状态设成用户勾选的那样 */
  const save = async (): Promise<void> => {
    const input: SpeechProviderInput = { kind: editing, baseUrl: baseUrl.trim(), appId: appId.trim(), voice }
    if (apiKey.trim()) input.apiKey = apiKey.trim()
    if (apiKey2.trim()) input.apiKey2 = apiKey2.trim()
    setBusy('save')
    setMessage(null)
    try {
      await window.api.speech.save(input)
      await refresh()
      toast('success', '语音配置已保存')
    } catch (err) {
      toast('error', `保存失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const test = async (): Promise<void> => {
    setBusy('test')
    setMessage(null)
    try {
      const result = await window.api.speech.test({
        kind: editing,
        baseUrl: baseUrl.trim(),
        appId: appId.trim(),
        voice,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(apiKey2.trim() ? { apiKey2: apiKey2.trim() } : {})
      })
      if (!result.ok) {
        setMessage({ kind: 'error', text: result.message })
        return
      }
      setMessage({ kind: 'ok', text: '连接成功，正在播放试听…' })
      // 把主进程返回的音频播放出来
      const bytes = Uint8Array.from(atob(result.audio), (c) => c.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }))
      previewAudio.current?.pause()
      const audio = new Audio(url)
      previewAudio.current = audio
      audio.onended = () => {
        setPreviewing(false)
        URL.revokeObjectURL(url)
      }
      await audio.play()
      setPreviewing(true)
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message })
      setPreviewing(false)
    } finally {
      setBusy('')
    }
  }

  const stopPreview = (): void => {
    previewAudio.current?.pause()
    previewAudio.current = null
    setPreviewing(false)
  }

  useEffect(() => stopPreview, [])

  const useThis = async (kind: SpeechProviderKind | ''): Promise<void> => {
    setBusy('active')
    try {
      await window.api.speech.setActive(kind)
      await refresh()
    } catch (err) {
      toast('error', `设置失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  return (
    <section className="panel mt-4 p-5">
      <div className="mb-1 flex items-center gap-2">
        <Volume2 size={15} className="text-accent/80" />
        <div className="section-title">朗读语音</div>
      </div>
      <p className="mb-3 text-[11px] leading-relaxed text-fg/35">
        朗读正文时用哪种声音。Windows 自带的语音可以直接用；想要更接近真人的声音，在下面接入一家在线语音服务。
      </p>

      {/* 声音来源 */}
      <div className="flex flex-wrap gap-2">
        <button
          className={active === '' ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'}
          disabled={busy === 'active'}
          onClick={() => void useThis('')}
        >
          {active === '' && <Check size={12} />} Windows 自带语音（免费）
        </button>
        {PROVIDERS.map((p) => {
          const ready = saved.some((s) => s.kind === p.kind && s.hasKey)
          const on = active === p.kind
          return (
            <button
              key={p.kind}
              className={on ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'}
              disabled={busy === 'active' || !ready}
              title={ready ? '' : '先在下面填好这一家的密钥并保存'}
              onClick={() => void useThis(p.kind)}
            >
              {on && <Check size={12} />} {p.label}
            </button>
          )
        })}
      </div>

      {/* 配置某一家 */}
      <div className="mt-4 rounded-xl border border-line/8 bg-fg/[0.02] p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1.5">
            {PROVIDERS.map((p) => (
              <button
                key={p.kind}
                className={'rounded-lg px-2.5 py-1 text-[12px] transition ' + (editing === p.kind ? 'bg-accent/15 text-accent' : 'text-fg/55 hover:bg-fg/10')}
                onClick={() => setEditing(p.kind)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {current?.hasKey && <span className="text-[11px] text-ok">已保存密钥</span>}
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-fg/30">{provider.help}</p>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="label">{provider.needs.apiKey}</span>
            <input
              className="input w-full font-mono text-[12px]"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={current?.hasKey ? `已保存（${current.keyHint}），不修改可以留空` : '填写密钥'}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          {provider.needs.apiKey2 && (
            <label className="block">
              <span className="label">{provider.needs.apiKey2}</span>
              <input
                className="input w-full font-mono text-[12px]"
                type="password"
                value={apiKey2}
                onChange={(e) => setApiKey2(e.target.value)}
                placeholder={current?.hasKey2 ? `已保存（${current.key2Hint}），不修改可以留空` : '填写密钥'}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          )}
          {provider.needs.appId && (
            <label className="block">
              <span className="label">{provider.needs.appId}</span>
              <input className="input w-full font-mono text-[12px]" value={appId} onChange={(e) => setAppId(e.target.value)} spellCheck={false} />
            </label>
          )}
          {provider.needs.baseUrl && (
            <label className="block">
              <span className="label">{provider.needs.baseUrl}</span>
              <input
                className="input w-full font-mono text-[12px]"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={editing === 'microsoft' ? 'eastasia' : editing === 'openai' ? 'https://api.openai.com/v1' : editing === 'volcengine' ? 'volcano_tts' : ''}
                spellCheck={false}
              />
            </label>
          )}
          <label className="block sm:col-span-2">
            <span className="label">音色</span>
            <select className="input w-full" value={voice} onChange={(e) => setVoice(e.target.value)}>
              {voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button className="btn-primary btn-sm" disabled={busy !== ''} onClick={() => void save()}>
            {busy === 'save' ? <Loader2 size={12} className="animate-spin" /> : null} 保存
          </button>
          <button className="btn-ghost btn-sm" disabled={busy !== ''} onClick={() => (previewing ? stopPreview() : void test())}>
            {busy === 'test' ? <Loader2 size={12} className="animate-spin" /> : previewing ? <Square size={12} /> : <Play size={12} />} {previewing ? '停止' : '试听'}
          </button>
          {message && <span className={'text-[12px] ' + (message.kind === 'ok' ? 'text-ok' : 'text-danger')}>{message.text}</span>}
        </div>
      </div>

      {active && (
        <p className="mt-2 text-[11px] leading-relaxed text-fg/30">
          朗读时使用「{PROVIDERS.find((p) => p.kind === active)?.label}」。在线语音按各家的规则计费（多数有免费额度），朗读正文会联网。
        </p>
      )}
    </section>
  )
}
