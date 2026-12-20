import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Search,
  ServerCog,
  Trash2,
  XCircle,
  Zap
} from 'lucide-react'
import type { AppSettings, ModelAbilities, ModelSettings, ProviderInput, ProviderProfile } from '@shared/types'
import { COMMON_EFFORTS, effortsDeclared, recommendedEffort, type EffortRole } from '@shared/effort'
import { Field, Modal, Spinner } from './ui'
import { useApp } from '../store/useApp'
import {
  PROVIDER_CATALOG,
  PROVIDER_CATEGORIES,
  hostOf,
  type ProviderCatalogItem,
  type ProviderCategory
} from '../lib/providerCatalog'

const EMPTY_MODELS: ModelSettings['models'] = {
  default: '',
  planner: '',
  writer: '',
  summarizer: '',
  judge: '',
  embedding: '',
  image: ''
}

const emptyForm = (): ProviderInput => ({
  name: '',
  baseUrl: '',
  apiKey: '',
  models: { ...EMPTY_MODELS },
  temperature: 0.85,
  maxTokens: 0,
  extraHeaders: '',
  preset: 'custom',
  apiFormat: 'openai',
  fetchedModels: []
})

const toForm = (p: ProviderProfile): ProviderInput => ({
  name: p.name,
  baseUrl: p.baseUrl,
  apiKey: p.apiKey,
  models: { ...EMPTY_MODELS, ...p.models },
  temperature: p.temperature,
  // 软件不再限制模型的输出。保存时一律写 0（不限），以前保存过的数值不再起作用
  maxTokens: 0,
  extraHeaders: p.extraHeaders,
  preset: p.preset,
  apiFormat: p.apiFormat || 'openai',
  fetchedModels: p.fetchedModels || []
})

const toModel = (f: ProviderInput): ModelSettings => ({
  baseUrl: f.baseUrl,
  apiKey: f.apiKey,
  apiFormat: f.apiFormat,
  models: f.models,
  temperature: f.temperature,
  // 思考强度按模型各存各的，和各模型的能力一起跟模型放在一起存
  reasoningEfforts: (f.models as ProviderInput['models'] & { reasoningEfforts?: Record<string, string> }).reasoningEfforts,
  modelAbilities: (f.models as ProviderInput['models'] & { modelAbilities?: ModelAbilities[] }).modelAbilities,
  concurrency: 1,
  extraHeaders: f.extraHeaders
})

function maskKey(k: string): string {
  if (!k) return '未填写'
  if (k.length <= 8) return '••••••'
  return `${k.slice(0, 4)}••••${k.slice(-4)}`
}

/**
 * 模型输入 + 已拉取模型的下拉选择 + 这一个模型的思考强度（原生 select，避免 datalist 在 Electron 里不弹出）。
 * 思考强度每个模型各选各的：选好模型后，这里直接列这个模型自己报的档
 */
/**
 * 模型输入 + 已拉取模型的下拉选择 + 这一个模型的思考强度（原生 select，避免 datalist 在 Electron 里不弹出）。
 * 思考强度每个模型各选各的：选好模型后，这里直接列这个模型自己报的档
 */
function ModelField({
  label,
  hint,
  value,
  placeholder,
  models,
  efforts = [],
  levelsDeclared = true,
  recommended = '',
  cannotThink = false,
  defaultEffort = '',
  effortValue = '',
  onEffortChange,
  unknownModel = false,
  onChange
}: {
  label: string
  hint?: string
  value: string
  placeholder?: string
  models: string[]
  /** 这个模型能选的思考档：模型服务声明的，或者它没声明时给出的常用档；空 = 这一格没有模型 */
  efforts?: string[]
  /** 这些档是不是模型服务自己声明的。不是时在旁边说明一句 */
  levelsDeclared?: boolean
  /** 软件为这个用途推荐的档位；空 = 这个模型不能调节思考 */
  recommended?: string
  /** 模型服务明确说这个模型不能思考 */
  cannotThink?: boolean
  /** 模型自己默认的档位（模型服务说明了才有） */
  defaultEffort?: string
  effortValue?: string
  onEffortChange?: (v: string) => void
  /** 填的模型不在已拉取的列表里：没有档位可选，给个提示 */
  unknownModel?: boolean
  onChange: (v: string) => void
}): React.ReactNode {
  const chip = (active: boolean): string =>
    `rounded-full border px-2 py-0.5 font-mono text-[10.5px] leading-none transition ${
      active ? 'border-accent/70 bg-accent/15 text-accent' : 'border-line/12 bg-fg/[0.02] text-fg/45 hover:border-line/25 hover:text-fg/80'
    }`
  return (
    <Field label={label} hint={hint}>
      <div className="space-y-1.5">
        <div className="flex gap-1.5">
          <input
            className="input min-w-0 font-mono text-[12px]"
            value={value}
            placeholder={placeholder}
            onChange={(e) => onChange(e.target.value)}
          />
          <select
            className="input w-[124px] shrink-0 text-[11px]"
            value=""
            onChange={(e) => {
              if (e.target.value) onChange(e.target.value)
            }}
            disabled={models.length === 0}
            title={models.length ? '从已拉取的模型中选择' : '先点「拉取模型列表」'}
          >
            <option value="">{models.length ? '选择模型' : '无列表'}</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
        {onEffortChange && (
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-0.5 text-[10px] text-fg/30">思考档位</span>
            <button
              type="button"
              className={chip(effortValue === '')}
              onClick={() => onEffortChange('')}
              title={recommended ? `用软件为这个用途推荐的档位：${recommended}` : '这个模型不能调节思考，推荐等于不指定档位'}
            >
              推荐
            </button>
            {efforts.map((e) => (
              <button
                key={e}
                type="button"
                className={chip(effortValue === e)}
                onClick={() => onEffortChange(e)}
                title={defaultEffort === e ? `${e}（模型自己的默认档）` : e}
              >
                {e}
                {defaultEffort === e ? ' ★' : ''}
              </button>
            ))}
            {!unknownModel && (efforts.length > 0 || cannotThink) && (
              <span className="text-[10px] leading-relaxed text-fg/35">
                {recommended ? `推荐 = ${recommended}` : '这个模型不能调节思考'}
              </span>
            )}
            {unknownModel && (
              <span className="text-[10px] leading-relaxed text-warn">这个模型不在已拉取的列表里，请确认模型名没有写错</span>
            )}
            {!unknownModel && !levelsDeclared && efforts.length > 0 && (
              <span className="text-[10px] leading-relaxed text-fg/35">模型服务没有说明这个模型的档位，以下是常用档位；模型不认某一档时，软件会自动不指定档位继续</span>
            )}
          </div>
        )}
      </div>
    </Field>
  )
}

export default function ProviderManager({ onSettings }: { onSettings: (s: AppSettings) => void }): React.ReactNode {
  const toast = useApp((s) => s.toast)

  const [providers, setProviders] = useState<ProviderProfile[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('')

  // 目录选择
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<'全部' | '自定义' | ProviderCategory>('全部')

  // 表单
  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<ProviderInput>(emptyForm())
  const [presetNote, setPresetNote] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [models, setModels] = useState<string[]>([])
  // 各模型的能力（思考档、最大输出），拉取模型列表时得到
  const [abilities, setAbilities] = useState<ModelAbilities[]>([])
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; latencyMs?: number } | null>(null)

  const refresh = useCallback(async () => {
    const list = await window.api.providers.list()
    setProviders(list)
    setLoading(false)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const active = useMemo(() => providers.find((p) => p.active), [providers])

  const applyResult = (r: { providers: ProviderProfile[]; settings: AppSettings }): void => {
    setProviders(r.providers)
    onSettings(r.settings)
  }

  const activate = async (id: string): Promise<void> => {
    setBusyId(id)
    try {
      applyResult(await window.api.providers.activate(id))
      toast('success', '已切换供应商')
    } catch (err) {
      toast('error', `切换失败：${(err as Error).message}`)
    } finally {
      setBusyId('')
    }
  }

  const remove = async (p: ProviderProfile): Promise<void> => {
    if (!window.confirm(`删除供应商「${p.name}」？`)) return
    setBusyId(p.id)
    try {
      applyResult(await window.api.providers.remove(p.id))
      toast('success', '已删除')
    } catch (err) {
      toast('error', `删除失败：${(err as Error).message}`)
    } finally {
      setBusyId('')
    }
  }

  const testSaved = async (p: ProviderProfile): Promise<void> => {
    setBusyId(p.id)
    try {
      const r = await window.api.settings.test(toModel(toForm(p)))
      toast(r.ok ? 'success' : 'error', `${p.name}：${r.message}`)
    } catch (err) {
      toast('error', `测试失败：${(err as Error).message}`)
    } finally {
      setBusyId('')
    }
  }

  const openCatalog = (): void => {
    setSearch('')
    setCategory('全部')
    setCatalogOpen(true)
  }

  const startForm = (item?: ProviderCatalogItem): void => {
    const base = emptyForm()
    if (item) {
      base.name = item.name
      base.baseUrl = item.baseUrl
      base.models = { ...EMPTY_MODELS, ...item.models }
      base.preset = item.id
      setPresetNote(item.note)
    } else {
      base.name = '我的配置'
      setPresetNote('填写任意 OpenAI 兼容服务地址，必须包含 /v1（例如 https://your-host/v1）；模型名按服务商文档填写。')
    }
    setForm(base)
    setEditingId(null)
    setModels([])
    // 新表单不能沿用上一个供应商的模型能力（档位、最大输出），否则思考强度下拉会显示错的档
    setAbilities([])
    setTestResult(null)
    setShowKey(false)
    setCatalogOpen(false)
    setFormOpen(true)
  }

  const startEdit = (p: ProviderProfile): void => {
    setForm(toForm(p))
    setEditingId(p.id)
    setPresetNote('')
    // 编辑时直接带出上次拉取的模型列表和各模型的能力，不用重新点「拉取」
    setModels(p.fetchedModels || [])
    setAbilities(p.models.modelAbilities || [])
    setTestResult(null)
    setShowKey(false)
    setFormOpen(true)
  }

  const patchForm = (patch: Partial<ProviderInput>): void => setForm({ ...form, ...patch })
  const [embedTestBusy, setEmbedTestBusy] = useState(false)
  const [embedResult, setEmbedResult] = useState<{ ok: boolean; message: string } | null>(null)

  const testEmbedding = async (): Promise<void> => {
    setEmbedTestBusy(true)
    try {
      const r = await window.api.settings.testEmbedding({
        baseUrl: form.baseUrl,
        apiKey: form.apiKey,
        apiFormat: form.apiFormat,
        models: form.models,
        temperature: form.temperature,
        concurrency: 1,
        extraHeaders: form.extraHeaders
      })
      setEmbedResult({ ok: r.ok, message: r.message })
    } catch (err) {
      setEmbedResult({ ok: false, message: `测试失败：${(err as Error).message}` })
    } finally {
      setEmbedTestBusy(false)
    }
  }

  const patchModelRole = (key: keyof ModelSettings['models'], value: string): void =>
    setForm({ ...form, models: { ...form.models, [key]: value } })

  const validate = (): string | null => {
    if (!form.name.trim()) return '请填写配置名称'
    if (!form.baseUrl.trim()) return '请填写 API 地址'
    if (!form.models.default.trim()) return '请填写默认模型名'
    return null
  }

  const save = async (activateAfter: boolean): Promise<void> => {
    const err = validate()
    if (err) {
      toast('error', err)
      return
    }
    setSaving(true)
    try {
      const r = editingId
        ? await window.api.providers.update(editingId, form)
        : await window.api.providers.create(form, activateAfter)
      applyResult(r)
      setFormOpen(false)
      toast('success', editingId ? '供应商配置已保存' : activateAfter ? '已保存并启用' : '已保存')
    } catch (e) {
      toast('error', `保存失败：${(e as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const testDraft = async (): Promise<void> => {
    setTesting(true)
    setTestResult(null)
    try {
      const r = await window.api.settings.test(toModel(form))
      setTestResult(r)
      if (r.ok && r.models) {
        // r.models 是每个模型的能力（名字、思考档、最大输出）
        setAbilities(r.models)
        setModels(r.models.map((m) => m.id))
        patchForm({ fetchedModels: r.models.map((m) => m.id), models: { ...form.models, modelAbilities: r.models } })
      }
      toast(r.ok ? 'success' : 'error', r.message)
    } catch (err) {
      setTestResult({ ok: false, message: (err as Error).message })
    } finally {
      setTesting(false)
    }
  }

  const fetchModels = async (): Promise<void> => {
    try {
      // 已保存的供应商把 id 一起传过去：主进程拉取成功后直接写库，下次打开表单即可选用
      const list = await window.api.settings.models({ ...toModel(form), providerId: editingId || undefined } as never)
      // 每个模型的能力（思考档、最大输出）也一起拿到，存进表单：请求时照它用
      setAbilities(list)
      setModels(list.map((m) => m.id))
      patchForm({ fetchedModels: list.map((m) => m.id), models: { ...form.models, modelAbilities: list } })
      toast('success', `获取到 ${list.length} 个模型`)
    } catch (err) {
      toast('error', `获取模型失败：${(err as Error).message}`)
    }
  }

  const q = search.trim().toLowerCase()
  const filtered = PROVIDER_CATALOG.filter((i) => {
    const catOk = category === '全部' || category === i.category
    const qOk = !q || i.name.toLowerCase().includes(q) || i.baseUrl.toLowerCase().includes(q) || i.note.toLowerCase().includes(q)
    return catOk && qOk
  })
  const showCustom = (category === '全部' || category === '自定义') && (!q || '自定义'.includes(q) || 'custom'.includes(q))

  // 思考档位按「模型的用途格子」各存各的（form.models.reasoningEfforts，key 是 default/planner/writer/summarizer/judge）。
  // 一格选了档，别的格子不会跟着变。某一格没单独选过、用的又是默认模型（比如写作模型留空）时，沿用「默认模型」那格选的档；
  // 在那一格点过「推荐」就按它自己的来（存一个空字符串做标记）
  const effortsOf = (
    role: EffortRole,
    modelValue: string
  ): { efforts: string[]; levelsDeclared: boolean; recommended: string; cannotThink: boolean; defaultEffort: string; value: string; unknownModel: boolean } => {
    const effModel = modelValue || form.models.default
    const a = abilities.find((x) => x.id === effModel)
    const map = (form.models as ProviderInput['models'] & { reasoningEfforts?: Record<string, string> }).reasoningEfforts || {}
    const hasOwn = Object.prototype.hasOwnProperty.call(map, role)
    // 没单独选过的格子，只有在「默认模型」那格选了具体档位时才沿用那一格；那一格也是推荐时，本格用自己的推荐档
    const inherit = !hasOwn && role !== 'default' && effModel === form.models.default ? map.default || '' : ''
    // 拉取过模型列表、但这格填的模型不在里面（比如旧模型名已经下线），给用户一个提示
    const unknownModel = !!modelValue && abilities.length > 0 && !abilities.some((x) => x.id === modelValue)
    // 模型服务声明了档位就用它声明的；没声明、或者还没拉取模型列表时，也给出常用档位，选了就照发。
    // 填了模型就能选，不用先拉取列表。模型服务明确说这个模型不能思考的，不列档位
    const declared = effortsDeclared(a)
    const cannotThink = !!effModel && a?.supportsReasoning === false
    const efforts = declared ? a.efforts : cannotThink || !effModel ? [] : COMMON_EFFORTS
    return {
      efforts,
      levelsDeclared: declared,
      recommended: effModel ? recommendedEffort(role, a) : '',
      cannotThink,
      defaultEffort: a?.defaultEffort || '',
      value: hasOwn ? map[role] || '' : inherit,
      unknownModel
    }
  }
  const patchEffort = (role: EffortRole, v: string): void => {
    const cur = { ...((form.models as ProviderInput['models'] & { reasoningEfforts?: Record<string, string> }).reasoningEfforts || {}) }
    // 存空字符串表示"这一格明确选了推荐"，和"没设过（跟随默认模型那格）"区分开
    cur[role] = v
    patchForm({ models: { ...form.models, reasoningEfforts: cur } })
  }
  // 直接铺给 ModelField 的思考档位属性：这个用途格子的档、推荐的档、当前选的档
  const effortProps = (
    role: EffortRole,
    modelValue: string
  ): { efforts: string[]; levelsDeclared: boolean; recommended: string; cannotThink: boolean; defaultEffort: string; effortValue: string; unknownModel: boolean; onEffortChange: (v: string) => void } => {
    const { efforts, levelsDeclared, recommended, cannotThink, defaultEffort, value, unknownModel } = effortsOf(role, modelValue)
    return { efforts, levelsDeclared, recommended, cannotThink, defaultEffort, effortValue: value, unknownModel, onEffortChange: (v) => patchEffort(role, v) }
  }

  return (
    <section className="panel mt-5 p-5">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <ServerCog size={15} className="text-accent/80" />
        <div className="section-title">模型接入</div>
        <span className="text-[10.5px] text-fg/25">
          {providers.length ? `${providers.length} 套配置 · 切换即生效` : '保存多套配置，随时切换'}
        </span>
        <div className="flex-1" />
        <button className="btn-primary btn-sm" onClick={openCatalog}>
          <Plus size={13} /> 添加供应商
        </button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-[12px] text-fg/30">
          <Spinner /> 加载供应商配置…
        </div>
      ) : providers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line/10 px-4 py-8 text-center">
          <ServerCog size={28} className="mx-auto text-fg/15" />
          <div className="mt-3 text-[13px] text-fg/60">还没有供应商配置</div>
          <p className="mx-auto mt-1 max-w-md text-[11.5px] leading-relaxed text-fg/30">
            添加一套供应商（DeepSeek、通义千问、Kimi、智谱、OpenAI 等），填好 Key 后即可开始写作。
          </p>
          <button className="btn-primary btn-sm mt-4" onClick={openCatalog}>
            <Plus size={13} /> 添加供应商
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {providers.map((p) => (
            <div
              key={p.id}
              className={`flex items-center gap-3 rounded-xl border px-3.5 py-3 transition ${
                p.active
                  ? 'border-emerald-500/25 bg-emerald-500/[0.05]'
                  : 'border-line/7 bg-fg/[0.02] hover:border-line/15'
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[13px] ${
                  p.active ? 'bg-emerald-500/15 text-ok' : 'bg-fg/6 text-accent/80'
                }`}
              >
                {p.name.slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[13px] text-fg/90">{p.name}</span>
                  {p.active && (
                    <span className="flex shrink-0 items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[9.5px] text-ok">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> 使用中
                    </span>
                  )}
                  <span className="shrink-0 text-[9.5px] text-fg/20">{p.models.default}</span>
                </div>
                <div className="mt-0.5 truncate text-[10.5px] text-fg/30">
                  {p.baseUrl} · Key {maskKey(p.apiKey)}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {!p.active && (
                  <button className="btn-ghost btn-sm" disabled={busyId === p.id} onClick={() => void activate(p.id)}>
                    {busyId === p.id ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />} 切换
                  </button>
                )}
                <button className="btn-ghost btn-sm" disabled={busyId === p.id} onClick={() => void testSaved(p)}>
                  测试
                </button>
                <button className="btn-ghost btn-sm" onClick={() => startEdit(p)}>
                  <Pencil size={12} /> 编辑
                </button>
                <button
                  className="rounded p-1.5 text-fg/30 hover:bg-red-500/15 hover:text-danger"
                  disabled={busyId === p.id}
                  onClick={() => void remove(p)}
                  title="删除"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {active && (
        <div className="mt-3 grid gap-2 rounded-xl border border-line/6 bg-fg/[0.02] px-3.5 py-3 text-[11px] leading-relaxed text-fg/40 sm:grid-cols-2 lg:grid-cols-4">
          <div>默认模型：<span className="text-fg/70">{active.models.default}</span></div>
          <div>写作：<span className="text-fg/70">{active.models.writer || active.models.default}</span></div>
          <div>摘要：<span className="text-fg/70">{active.models.summarizer || active.models.default}</span></div>
          <div>温度：<span className="text-fg/70">{active.temperature}</span></div>
        </div>
      )}

      {/* ---------------- 目录选择 ---------------- */}
      <Modal
        open={catalogOpen}
        title="添加供应商"
        subtitle="选择主流厂商预设，或使用自定义配置"
        onClose={() => setCatalogOpen(false)}
        width="max-w-4xl"
      >
        <div className="space-y-4">
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg/25" />
            <input
              className="input pl-9"
              placeholder="搜索名称或网址，例如 deepseek、kimi、智谱、openrouter"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoFocus
            />
          </div>

          <div className="flex flex-wrap gap-1.5">
            {PROVIDER_CATEGORIES.map((c) => {
              const count = c === '全部' ? PROVIDER_CATALOG.length + 1 : c === '自定义' ? 1 : PROVIDER_CATALOG.filter((i) => i.category === c).length
              return (
                <button
                  key={c}
                  className={`rounded-lg px-2.5 py-1.5 text-[11.5px] transition ${
                    category === c ? 'bg-accent/15 text-accent' : 'text-fg/40 hover:bg-fg/5 hover:text-fg/75'
                  }`}
                  onClick={() => setCategory(c)}
                >
                  {c} <span className="text-[9.5px] opacity-50">{count}</span>
                </button>
              )
            })}
          </div>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            {showCustom && (
              <button
                className="rounded-xl border border-dashed border-line/15 bg-fg/[0.02] px-3 py-3 text-left transition hover:border-accent/40 hover:bg-fg/[0.04]"
                onClick={() => startForm()}
              >
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-fg/6 text-accent/80">
                    <Pencil size={14} />
                  </div>
                  <div>
                    <div className="text-[12.5px] text-fg/85">自定义配置</div>
                    <div className="text-[10px] text-fg/25">手动填写地址与 Key</div>
                  </div>
                </div>
              </button>
            )}
            {filtered.map((item) => (
              <button
                key={item.id}
                className="rounded-xl border border-line/8 bg-fg/[0.02] px-3 py-3 text-left transition hover:border-accent/40 hover:bg-fg/[0.04]"
                onClick={() => startForm(item)}
              >
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fg/6 text-[12px] text-accent/80">
                    {item.name.slice(0, 1)}
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] text-fg/85">{item.name}</div>
                    <div className="truncate text-[10px] text-fg/25">{hostOf(item.baseUrl)}</div>
                  </div>
                </div>
              </button>
            ))}
          </div>

          {filtered.length === 0 && !showCustom && (
            <div className="py-8 text-center text-[12px] text-fg/25">没有匹配的供应商，换个关键词试试。</div>
          )}
        </div>
      </Modal>

      {/* ---------------- 配置表单 ---------------- */}
      <Modal
        open={formOpen}
        title={editingId ? '编辑供应商' : '添加供应商'}
        subtitle={editingId ? '修改后保存，使用中的配置会立即同步' : '填好地址与 Key，保存后即可使用'}
        onClose={() => setFormOpen(false)}
        width="max-w-3xl"
        footer={
          <>
            <button className="btn-ghost" onClick={() => setFormOpen(false)}>
              取消
            </button>
            <button className="btn-ghost" disabled={testing} onClick={() => void testDraft()}>
              {testing ? <Loader2 size={14} className="animate-spin" /> : <ServerCog size={14} />} 测试连接
            </button>
            <button className="btn-ghost" disabled={saving} onClick={() => void save(false)}>
              <Save size={14} /> 仅保存
            </button>
            <button className="btn-primary" disabled={saving} onClick={() => void save(true)}>
              {saving ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
              {editingId ? '保存并启用' : '保存并启用'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          {presetNote && (
            <p className="rounded-lg border border-line/6 bg-fg/[0.02] px-3 py-2 text-[11.5px] leading-relaxed text-fg/40">
              {presetNote}
            </p>
          )}

          {testResult && (
            <div
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px] ${
                testResult.ok
                  ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-ok'
                  : 'border-red-500/25 bg-red-500/[0.06] text-danger'
              }`}
            >
              {testResult.ok ? <CheckCircle2 size={14} className="mt-0.5" /> : <XCircle size={14} className="mt-0.5" />}
              <span className="leading-relaxed">
                {testResult.message}
                {testResult.latencyMs ? ` · ${testResult.latencyMs}ms` : ''}
              </span>
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            <Field label="配置名称">
              <input className="input" value={form.name} onChange={(e) => patchForm({ name: e.target.value })} placeholder="例如 DeepSeek 主号" />
            </Field>
            <Field
              label="API 地址"
              hint={form.apiFormat === 'anthropic' ? '例如 https://api.anthropic.com，软件会自动拼接 /v1/messages' : '任意 OpenAI 兼容服务，需包含 /v1'}
            >
              <input
                className="input font-mono text-[12px]"
                value={form.baseUrl}
                onChange={(e) => patchForm({ baseUrl: e.target.value })}
                placeholder={form.apiFormat === 'anthropic' ? 'https://api.anthropic.com' : 'https://your-host/v1'}
              />
            </Field>
            <Field label="API 格式" hint={form.apiFormat === 'anthropic' ? 'Claude 原生协议（x-api-key + /v1/messages）' : '绝大多数中转与服务商都是这种'}>
              <select
                className="input"
                value={form.apiFormat || 'openai'}
                onChange={(e) => patchForm({ apiFormat: e.target.value as 'openai' | 'anthropic' })}
              >
                <option value="openai">OpenAI 兼容（/chat/completions）</option>
                <option value="anthropic">Anthropic（Claude 原生 /messages）</option>
              </select>
            </Field>
          </div>

          <Field label="API Key" hint="使用系统安全存储加密后落盘">
            <div className="relative">
              <input
                type={showKey ? 'text' : 'password'}
                className="input pr-10 font-mono text-[12px]"
                value={form.apiKey}
                onChange={(e) => patchForm({ apiKey: e.target.value })}
                placeholder="sk-..."
              />
              <button
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-fg/30 hover:text-fg/70"
                onClick={() => setShowKey(!showKey)}
                tabIndex={-1}
                title={showKey ? '隐藏' : '显示'}
              >
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </Field>

          <div className="flex flex-wrap items-center gap-2">
            <div className="text-[12px] font-medium text-fg/70">模型</div>
            <span className="text-[10.5px] text-fg/25">除默认模型外均可留空，留空则跟随默认</span>
            <div className="flex-1" />
            {models.length > 0 && (
              <span className="text-[10.5px] text-ok">
                已获取 {models.length} 个，可在每个字段右侧下拉选择
              </span>
            )}
            <button className="btn-ghost btn-sm" onClick={() => void fetchModels()}>
              <RefreshCw size={12} /> 拉取模型列表
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <ModelField
              label="默认模型"
              value={form.models.default}
              placeholder="必填，例如 deepseek-chat"
              models={models}
              {...effortProps('default', form.models.default)}
              onChange={(v) => patchModelRole('default', v)}
            />
            <ModelField
              label="策划模型（选题/设定/大纲）"
              value={form.models.planner}
              placeholder="留空则用默认模型"
              models={models}
              {...effortProps('planner', form.models.planner)}
              onChange={(v) => patchModelRole('planner', v)}
            />
            <ModelField
              label="写作模型（正文）"
              value={form.models.writer}
              placeholder="留空则用默认模型"
              models={models}
              {...effortProps('writer', form.models.writer)}
              onChange={(v) => patchModelRole('writer', v)}
            />
            <ModelField
              label="摘要模型"
              value={form.models.summarizer}
              placeholder="留空则用默认模型"
              models={models}
              {...effortProps('summarizer', form.models.summarizer)}
              onChange={(v) => patchModelRole('summarizer', v)}
            />
            <ModelField
              label="审校模型"
              value={form.models.judge}
              placeholder="留空则用默认模型"
              models={models}
              {...effortProps('judge', form.models.judge)}
              onChange={(v) => patchModelRole('judge', v)}
            />
            <ModelField
              label="向量模型（可不填）"
              hint="不填也能正常写作：软件会用自带的方式在书里查找相关情节。只有你的服务商提供专门的向量模型时才需要填"
              value={form.models.embedding}
              placeholder="不用填，除非服务商明确提供向量模型"
              models={models}
              onChange={(v) => patchModelRole('embedding', v)}
            />
            <ModelField
              label="绘图模型（可不填）"
              hint="封面工作台用它生成封面。填你的模型服务提供的图片生成模型名；不填就不能用 AI 生成封面"
              value={form.models.image}
              placeholder="不用填，除非要用封面工作台生成封面"
              models={models}
              onChange={(v) => patchModelRole('image', v)}
            />
            <div className="-mt-2 flex items-center gap-2">
              <button
                className="btn-ghost btn-sm"
                disabled={!!embedTestBusy}
                onClick={() => void testEmbedding()}
              >
                {embedTestBusy ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} 测试向量模型
              </button>
              {embedResult && (
                <span className={`text-[10.5px] ${embedResult.ok ? 'text-ok' : 'text-warn'}`}>
                  {embedResult.message}
                </span>
              )}
            </div>
          </div>

          <p className="text-[10.5px] leading-relaxed text-fg/30">
            每个模型格子下面的「思考档位」小按钮各格各设、互不影响（某一格模型留空、走默认模型时，先沿用「默认模型」那格的档；在这一格点过「推荐」就按它自己的来）。档位的名字由模型服务自己报，不同模型不一样（比如 deepseek-v4.1-flash 是 low / high / max，deepseek-v4.1-flash-1214-max 是 light / high / extra_high），带 ★ 的是这个模型自己的默认档；「推荐」是用软件为这个用途挑的档位，旁边写着当前是哪一档（写正文推荐想得深一些；细纲、审校和摘要推荐想得浅一些，因为这几样要一次输出很多内容或者要读很多遍，想得越深越慢，也越容易被模型服务拒绝）。想得越深答得越稳，也越慢。
          </p>

          <div className="grid gap-3 md:grid-cols-2">
            <Field label="温度" hint="0.7~0.95 更像网文">
              <input
                type="number"
                step={0.05}
                min={0}
                max={2}
                className="input"
                value={form.temperature}
                onChange={(e) => patchForm({ temperature: Number(e.target.value) })}
              />
            </Field>
            <Field label="额外请求头（JSON）">
              <input
                className="input font-mono text-[11px]"
                value={form.extraHeaders}
                onChange={(e) => patchForm({ extraHeaders: e.target.value })}
                placeholder='{"X-Trace":"1"}'
              />
            </Field>
          </div>
        </div>
      </Modal>
    </section>
  )
}
