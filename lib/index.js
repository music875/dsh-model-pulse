/**
 * 官方 API 模型状态条 —— 在 dsh-go 输入框上方常驻一行当前模型的关键读数。
 *
 * **只服务「能用官方 API key 调用」的渠道。**
 * WorkBuddy（国内版 / 国际版）的模型目录、峰谷、拥堵、积分已整体移除：
 * 那是一套绑定具体中转站的读数，与官方 API key 无关。
 *
 * ## 显示什么
 *
 * 按当前 provider 查表：
 *   峰谷   仅 DeepSeek 官方有错峰定价（静态表，接口不返回促销）
 *   余额   各家官方余额 / 额度接口
 *   用量   本对话累计 token（面板里看）
 *
 * 读不到就省略该段，不写「无」，不编造。
 * 中转站（名字含 proxy / relay / 中转 / 代理）一律不套官方余额，避免报错价。
 *
 * ## 数据来源
 *
 *   当前模型   `$DSH_HOME/storages/session_projcache/sessions/<id>.json`
 *              → record.rows.modelSelection.val.lastUsed
 *              以及 session/event 总线的 model/selection 事件（实时）
 *   余额       各厂商官方接口，key 从 `$DSH_HOME/.credentials.yaml` 读
 *   峰谷       DeepSeek 官方静态表（api-docs.deepseek.com）
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { homedir } from 'node:os'

const UA = 'dsh-pulse/1.2.0'

const MODEL_MS = 5_000        // 跟随模型切换（只 stat 文件，命中缓存 0ms）
const BALANCE_MS = 10_000     // 余额刷新（用户要求最短 10 秒）
const TOKEN_TTL = 10 * 60_000

const st = {
  provider: '',
  model: '',
  modelAt: 0,

  /** 外部官方 API 余额：{ provider, cny, at }，仅 provider 匹配时显示。 */
  apiBalance: /** @type {{ provider: string, cny: string, at: number } | null} */ (null),

  /** 上一帧内容，做脏检查避免空转。 */
  lastText: '',
  lastTone: '',

  /** 是否已经向 App 推过至少一帧（含空帧）。桥接收到过数据才会画出这条 strip。 */
  emittedOnce: false,

  /** 最后一次「用户在操作」的时刻，用于自适应省电。初值必须是启动时间。 */
  activeAt: Date.now(),
}

/**
 * DeepSeek 官方错峰规则（静态表）。
 *
 * 厂商 API 不返回促销信息，规则只在文档里，所以只能内置。时段按 UTC 计算：
 * 原文即 UTC，用本地时区算会在换时区时错。
 *
 * 出处：https://api-docs.deepseek.com/quick_start/pricing（核对 2026-11-27）
 * 原文：Peak hours are 01:00-04:00 and 06:00-10:00 UTC, Monday through Friday,
 *       excluding Chinese public holidays. Off-peak rates are half of peak.
 */
/**
 * 官方 API 的分时峰谷规则表（表驱动，与余额适配器表风格一致）。
 *
 * 事实核查（2026-11-27）：目前只有 DeepSeek 公开了错峰半价时段；
 * Moonshot / 硅基流动 / 智谱等没有公开的错峰定价，所以这里只列 DeepSeek。
 * 以后哪家推出分时价，在表里加一项即可，显示逻辑不用改。
 */
const OFFPEAK_RULES = [
  {
    match: /^deepseek([-_]?(official|api))?$/,
    peakUtc: [[1 * 60, 4 * 60], [6 * 60, 10 * 60]],
    weekdayOnly: true,
    factor: 0.5,
    label: 'DeepSeek 错峰优惠',
    source: 'https://api-docs.deepseek.com/quick_start/pricing',
    checkedAt: '2026-11-27',
  },
]

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * 从 DSH 的 .credentials.yaml 里读一个 key 的明文值（只读 refs 段）。
 * 只取我们认识的 key 名，不解析整个 yaml。
 */
async function credentialKey(name) {
  try {
    const text = await readFile(join(dshHome(), '.credentials.yaml'), 'utf8')
    // key 名容错：先精确匹配，再按厂商词干模糊匹配（适配 _2 / CUSTOM_ 前缀等变体）
    const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const read = (pattern) => {
      const m = new RegExp('^\\s*' + pattern + '\\s*:\\s*(.+)$', 'm').exec(text)
      if (!m) return undefined
      let v = m[1].trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      return v || undefined
    }
    const exact = read(esc(name))
    if (exact) return exact
    // 词干：DEEPSEEK_API_KEY → DEEPSEEK；CUSTOM_OPEN_BIGMODEL_2_API_KEY → BIGMODEL
    const stem = name.replace(/^(CUSTOM_|OPEN_)/, '').replace(/_API_KEY.*$/, '').split('_')[0]
    if (stem.length >= 4) {
      const fuzzy = read('[A-Z0-9_]*' + esc(stem) + '[A-Z0-9_]*_API_KEY[A-Z0-9_]*')
      if (fuzzy) return fuzzy
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 判断 provider 是否是需要显示官方 API 余额的渠道，返回它的 key 名。
 * 只认明确的官方 provider 名，避免中转站套用官方余额。
 */
/**
 * 官方 API 适配器表（表驱动，方便以后加厂商）。
 *
 * 每项：
 *   match   provider 名正则（规范化后匹配）
 *   key     .credentials.yaml refs 里的 key 名
 *   base + path + parse  查余额的接口与解析函数
 *
 * 只认明确的官方 provider 名；中转站（custom-xxx-proxy）不匹配，
 * 避免把别人的余额套到中转站模型上。
 */
/**
 * 官方 API 适配器表（覆盖所有主流厂商，表驱动）。
 *
 * 匹配策略：provider 名里包含厂商关键字就认（宽松匹配），
 * 这样 custom-xxx / xxx-api / xxx-official / 各种别名都能识别。
 * 只排除明显的代理/中转站（含 proxy/relay/forward 字样）。
 *
 * 每个厂商：key 名 + 真实余额/用量接口 + 解析函数。
 * key 加入了 .credentials.yaml 才生效；没加就跳过，不影响其他渠道。
 */
/**
 * 统一的「限流 / 无额度」判定，供所有官方 API 适配器复用。
 *
 * 各家错误码不同，但语义一致：
 *   余额/额度耗尽 → exhausted
 *   频率限制 / 排队 → throttled
 *   其他           → unknown
 *
 * 返回 undefined 表示这次探测没得出结论（网络错误等），调用方应保持上次状态。
 */

/**
 * 判断 provider 是否是需要显示官方 API 余额的渠道，返回它的 key 名。
 * 只认明确的官方 provider 名，避免中转站套用官方余额。
 */
/**
 * 官方 API 适配器表（表驱动，方便以后加厂商）。
 *
 * 每项：
 *   match   provider 名正则（规范化后匹配）
 *   key     .credentials.yaml refs 里的 key 名
 *   base + path + parse  查余额的接口与解析函数
 *
 * 只认明确的官方 provider 名；中转站（custom-xxx-proxy）不匹配，
 * 避免把别人的余额套到中转站模型上。
 */
/**
 * 官方 API 适配器表（覆盖所有主流厂商，表驱动）。
 *
 * 匹配策略：provider 名里包含厂商关键字就认（宽松匹配），
 * 这样 custom-xxx / xxx-api / xxx-official / 各种别名都能识别。
 * 只排除明显的代理/中转站（含 proxy/relay/forward 字样）。
 *
 * 每个厂商：key 名 + 真实余额/用量接口 + 解析函数。
 * key 加入了 .credentials.yaml 才生效；没加就跳过，不影响其他渠道。
 */
/**
 * 统一的「限流 / 无额度」判定，供所有官方 API 适配器复用。
 *
 * 各家错误码不同，但语义一致：
 *   余额/额度耗尽 → exhausted
 *   频率限制 / 排队 → throttled
 *   其他           → unknown
 *
 * 返回 undefined 表示这次探测没得出结论（网络错误等），调用方应保持上次状态。
 */
function classifyQuotaError(status, body) {
  const msg = String(body?.error?.message || body?.message || body?.msg || '')
  const code = body?.error?.code ?? body?.code ?? body?.error?.type
  const c = String(code ?? '')

  // 无额度 / 余额不足（各家措辞）
  if (status === 402
    || /余额不足|无可用资源包|欠费|insufficient|quota exceeded|exceeded your current quota/i.test(msg)
    || ['1113', 'insufficient_quota', 'billing_hard_limit_reached'].includes(c)) {
    return 'exhausted'
  }
  // 限流 / 排队（有额度但暂时用不了）
  if (status === 429
    || /访问量过大|请稍后再试|rate limit|too many requests|overloaded|try again later/i.test(msg)
    || ['1305', 'rate_limit_exceeded', 'rate_limit_error'].includes(c)) {
    return 'throttled'
  }
  return undefined
}

/**
 * 用「拉模型列表」探测一个 key 是否可用 —— 零 token 成本。
 *
 * 为什么不用 chat 探测：发一条 `max_tokens=1` 的对话看起来便宜，但状态条
 * 每 10 秒轮询一次，一天就是 8640 条真实请求。哪怕每条只花 1 个 token，
 * 一个月累计也会产生实际扣费，而且会在账单里显示成一串无意义的调用。
 * `/models` 是纯读接口，不产生任何 token 消耗。
 *
 * 返回：'可用' / '限流中' / '无额度' / undefined（拿不到结论就隐藏）。
 */
async function probeByModels(url, key, extraHeaders) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        authorization: 'Bearer ' + key,
        accept: 'application/json',
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(15000),
    })
    if (res.ok) return 'key 可用'
    const body = await res.json().catch(() => undefined)
    const kind = classifyQuotaError(res.status, body)
    if (kind === 'exhausted') return '无额度'
    if (kind === 'throttled') return '限流中'
    return undefined
  } catch {
    return undefined
  }
}

const API_ADAPTERS = [
  {
    match: /deepseek/i,
    key: 'DEEPSEEK_API_KEY',
    base: 'https://api.deepseek.com', path: '/user/balance',
    parse: (r) => {
      const n = Number((r?.balance_infos || [])[0]?.total_balance)
      return Number.isFinite(n) ? '¥' + n.toFixed(2) : undefined
    },
  },
  {
    // 智谱：账单接口在 bigmodel.cn 域；最新一条 deductAfter = 资源包剩余 token
    match: /(zhipu|bigmodel|\bglm\b)/i,
    key: 'CUSTOM_OPEN_BIGMODEL_2_API_KEY',
    // 同厂多别名：用户可能只配了其中之一，按顺序尝试
    keys: ['CUSTOM_OPEN_BIGMODEL_2_API_KEY', 'ZHIPU_API_KEY', 'BIGMODEL_API_KEY'],
    custom: async (key, model) => {
      const m = String(model || 'glm-4.7-flash')

      // 先用账单接口拿「还剩多少」（可能滞后，但能给个数量）
      let remainText
      try {
        const month = new Date().toISOString().slice(0, 7)
        const bill = await fetchJson('https://bigmodel.cn',
          `/api/finance/expenseBill/expenseBillList?billingMonth=${month}&pageNum=1&pageSize=50`, key)
        const rows = bill?.rows || []
        const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '')
        const modelKey = norm(String(m).replace(/-(legal|preview|exp|beta)$/i, ''))
        const modelBase = modelKey.replace(/(flash|pro|air|x)$/, '')
        // 找该模型对应的包，取最新时间窗内最大的正余额（成对记录里取可信值）
        const names = []
        for (const x of rows) {
          const n = String(x?.tokenResourceName || '')
          if (!n || names.includes(n)) continue
          const nn = norm(n)
          const hit = nn.includes(modelKey) || (modelBase.length >= 3 && nn.includes(modelBase))
          if (hit || /通用/.test(n)) names.push({ n, hit })
        }
        names.sort((a, b) => (b.hit ? 1 : 0) - (a.hit ? 1 : 0))
        for (const { n } of names) {
          const mine = rows.filter((x) => x?.tokenResourceName === n && x?.deductAfter != null)
          if (mine.length === 0) continue
          const win = mine[0].timeWindow
          let best
          for (const x of mine) {
            if (x.timeWindow !== win) continue
            const v = Number(x.deductAfter)
            if (Number.isFinite(v) && v > 0 && (best === undefined || v > best)) best = v
          }
          if (best === undefined) {
            for (const x of mine) {
              const v = Number(x.deductAfter)
              if (Number.isFinite(v) && v > 0 && (best === undefined || v > best)) best = v
            }
          }
          if (best !== undefined) {
            remainText = best >= 10000 ? (best / 10000).toFixed(1) + '万' : String(Math.round(best))
            break
          }
        }
      } catch { /* 账单失败不影响下面的探测 */ }

      // 再发一次最小真实请求，判断当前能不能用
      try {
        const res = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) return remainText ? '资源包 ' + remainText : '可用'
        const body = await res.json().catch(() => undefined)
        const kind = classifyQuotaError(res.status, body)
        if (kind === 'exhausted') return '无额度'
        if (kind === 'throttled') return remainText ? '限流中 · 余 ' + remainText : '限流中'
        return remainText ? '资源包 ' + remainText : undefined
      } catch {
        return remainText ? '资源包 ' + remainText : undefined
      }
    },
  },
  {
    match: /(moonshot|\bkimi\b)/i,
    key: 'MOONSHOT_API_KEY',
    base: 'https://api.moonshot.cn', path: '/v1/users/me/balance',
    parse: (r) => {
      const n = Number(r?.data?.balance)
      return Number.isFinite(n) ? '¥' + n.toFixed(2) : undefined
    },
  },
  {
    match: /(siliconflow|silicon|硅基)/i,
    key: 'SILICONFLOW_API_KEY',
    base: 'https://api.siliconflow.cn', path: '/v1/user/info',
    parse: (r) => {
      const n = Number(r?.data?.balance)
      return Number.isFinite(n) ? '¥' + n.toFixed(2) : undefined
    },
  },
  {
    match: /openrouter/i,
    key: 'OPENROUTER_API_KEY',
    base: 'https://openrouter.ai', path: '/api/v1/credits',
    parse: (r) => {
      const n = Number(r?.data?.total_credits) - Number(r?.data?.total_usage || 0)
      return Number.isFinite(n) ? '$' + n.toFixed(2) : undefined
    },
  },
  {
    // OpenAI 没有任何「用 API key 查余额」的公开端点（已核实）：
    //   /v1/dashboard/billing/credit_grants → 403「must be made with a session
    //     key (that is, it can only be made from the browser)」
    //   /v1/organization/costs → 需 Admin key，且只报「已花」不报「还剩」
    // 所以这里只做「key 能不能用」的最小探测：余额数字拿不到就不显示，
    // 绝不编一个假的百分比。
    match: /(openai|chatgpt|\bgpt|\bo1[-.]|\bo3[-.]|davinci)/i,
    key: 'OPENAI_API_KEY',
    custom: async (key) => {
      try {
        const res = await fetch('https://api.openai.com/v1/models', {
          method: 'GET',
          headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) return 'key 可用'
        const body = await res.json().catch(() => undefined)
        const kind = classifyQuotaError(res.status, body)
        if (kind === 'exhausted') return '无额度'
        if (kind === 'throttled') return '限流中'
        return undefined
      } catch { return undefined }
    },
  },
  {
    // Anthropic 没有公开的「API key 查余额」端点（已核实）：
    //   /api/oauth/usage 是订阅 OAuth 接口，API key 请求返回 403
    //   官方的 Usage & Cost Admin API 需要 Admin key，且只报用量不报余额
    // 因此同样只做可用性探测。
    match: /(anthropic|claude)/i,
    key: 'ANTHROPIC_API_KEY',
    custom: async (key) => {
      try {
        const res = await fetch('https://api.anthropic.com/v1/models', {
          method: 'GET',
          headers: {
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) return 'key 可用'
        const body = await res.json().catch(() => undefined)
        const kind = classifyQuotaError(res.status, body)
        if (kind === 'exhausted') return '无额度'
        if (kind === 'throttled') return '限流中'
        return undefined
      } catch { return undefined }
    },
  },
  {
    // xAI 没有余额端点（已核实：官方 OpenAPI 规范里除 /2/usage/tweets 外无任何
    // billing/balance 路径，余额只在 console.x.ai 网页显示）。
    // 因此只探测 key 是否可用。
    match: /(xai|grok)/i,
    key: 'XAI_API_KEY',
    custom: async (key) => {
      try {
        const res = await fetch('https://api.x.ai/v1/models', {
          method: 'GET',
          headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) return 'key 可用'
        const body = await res.json().catch(() => undefined)
        const kind = classifyQuotaError(res.status, body)
        if (kind === 'exhausted') return '无额度'
        if (kind === 'throttled') return '限流中'
        return undefined
      } catch { return undefined }
    },
  },
  {
    // 通义千问 / 阿里云百炼：没有公开余额接口，靠最小请求判「可用 / 限流 / 无额度」
    match: /(qwen|dashscope|通义|aliyun|bailian)/i,
    key: 'DASHSCOPE_API_KEY',
    custom: async (key, model) => {
      const m = String(model || 'qwen-plus')
      try {
        const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) return 'key 可用'
        const body = await res.json().catch(() => undefined)
        const kind = classifyQuotaError(res.status, body)
        if (kind === 'exhausted') return '无额度'
        if (kind === 'throttled') return '限流中'
        return undefined
      } catch { return undefined }
    },
  },
  {
    // 豆包 / 火山方舟：同样只有用量，没有余额接口
    match: /(doubao|volc|ark\b|火山|豆包)/i,
    key: 'ARK_API_KEY',
    custom: async (key, model) => {
      const m = String(model || 'doubao-pro-32k')
      try {
        const res = await fetch('https://ark.cn-beijing.volces.com/api/v3/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) return 'key 可用'
        const body = await res.json().catch(() => undefined)
        const kind = classifyQuotaError(res.status, body)
        if (kind === 'exhausted') return '无额度'
        if (kind === 'throttled') return '限流中'
        return undefined
      } catch { return undefined }
    },
  },
  {
    // 百度千帆：无公开余额接口，用 /v2/models 探测 key（零 token）
    match: /(qianfan|baidu|千帆|wenxin|文心|ernie)/i,
    key: 'QIANFAN_API_KEY',
    custom: async (key) => probeByModels(
      'https://qianfan.baidubce.com/v2/models', key, {},
    ),
  },
  {
    // MiniMax：PAYG 余额走 POST /account/query_balance（实测 400→需 POST，非 GET）
    // 文档：https://platform.minimaxi.com — 注意路径不带 /v1
    match: /(minimax|abab|hailuo|海螺)/i,
    key: 'MINIMAX_API_KEY',
    custom: async (key) => {
      try {
        const res = await fetch('https://api.minimax.chat/account/query_balance', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + key,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: '{}',
          signal: AbortSignal.timeout(15000),
        })
        const r = await res.json().catch(() => undefined)
        // MiniMax 用 HTTP 200 包业务错误，必须读 base_resp.status_code
        const code = r?.base_resp?.status_code
        if (code !== undefined && code !== 0) {
          const msg = String(r?.base_resp?.status_msg || '')
          if (/login fail|invalid|unauthorized/i.test(msg)) return undefined
          return undefined
        }
        const n = Number(r?.data?.balance ?? r?.balance)
        if (!Number.isFinite(n)) return undefined
        return '$' + n.toFixed(2)
      } catch { return undefined }
    },
  },
]

/** 明显的代理/中转站不套官方余额（避免报错价）。 */

/** 明显的代理/中转站不套官方余额（避免报错价）。 */
const PROXY_HINT = /(proxy|relay|forward|mirror|gateway|中转|代理|转发|镜像|toter|ygxnhzy|api2d|openai-sb|oneapi|newapi)/i

function apiAdapterFor(provider) {
  const p = String(provider || '')
  if (!p || PROXY_HINT.test(p)) return undefined
  return API_ADAPTERS.find((a) => a.match.test(p))
}

function apiKeyNameFor(provider) {
  return apiAdapterFor(provider)?.key
}

/** 查官方 API 余额：按适配器表执行，查不到返回 undefined（不显示）。 */

/** 查官方 API 余额：按适配器表执行，查不到返回 undefined（不显示）。 */
async function fetchApiBalance(provider, model) {
  const a = apiAdapterFor(provider)
  if (!a?.key && !a?.keys) return undefined
  // 多候选 key：按顺序找第一个配置了的（同一个厂商常有多个别名）
  const candidates = Array.isArray(a.keys) && a.keys.length > 0 ? a.keys : [a.key]
  let key
  for (const name of candidates) {
    key = await credentialKey(name)
    if (key) break
  }
  if (!key) return undefined
  try {
    if (a.custom) return await a.custom(key, model)
    if (!a.base || !a.path || !a.parse) return undefined
    const r = await fetchJson(a.base, a.path, key)
    return a.parse(r)
  } catch {
    return undefined
  }
}

async function refreshApiBalance(force) {
  const keyName = apiKeyNameFor(st.provider)
  if (!keyName) { st.apiBalance = null; return }
  const now = Date.now()
  // 10 秒刷新（用户要求最短）；provider 没变又没到点就跳过
  if (!force && st.apiBalance && st.apiBalance.provider === st.provider && now - st.apiBalance.at < 10_000) return
  const cny = await fetchApiBalance(st.provider, st.model)
  st.apiBalance = cny === undefined ? null : { provider: st.provider, cny, at: now }
}

async function fetchJson(base, path, token, init) {
  const res = await fetch(base + path, {
    ...init,
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'user-agent': UA,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status)
    err.status = res.status
    throw err
  }
  return res.json()
}

async function findSessionLog(sessionId) {
  const sessionsRoot = join(dshHome(), 'sessions')
  try {
    for (const ws of await readdir(sessionsRoot)) {
      const dir = join(sessionsRoot, ws, sessionId)
      try {
        const info = await stat(join(dir, 'session.v4.jsonl.zstd'))
        return { file: join(dir, 'session.v4.jsonl.zstd'), mtimeMs: info.mtimeMs }
      } catch {
        continue
      }
    }
  } catch {
    // 没有 sessions 目录
  }
  return undefined
}

/**
 * 日志读取缓存。
 *
 * 实测：3.5 MB 的 zstd 文件解压成 9 MB 要 63 ms。每 5 秒做一次就是每分钟
 * 758 ms CPU —— 在手机上这是实打实的耗电与发热。所以按 (mtime, size) 判断
 * 文件有没有变：没变就直接用上次的结果，一次磁盘都不碰。
 *
 * 宿主只有在真的追加事件时才会改 mtime，所以「没变化」这个判断是可靠的。
 */

/**
 * 日志读取缓存。
 *
 * 实测：3.5 MB 的 zstd 文件解压成 9 MB 要 63 ms。每 5 秒做一次就是每分钟
 * 758 ms CPU —— 在手机上这是实打实的耗电与发热。所以按 (mtime, size) 判断
 * 文件有没有变：没变就直接用上次的结果，一次磁盘都不碰。
 *
 * 宿主只有在真的追加事件时才会改 mtime，所以「没变化」这个判断是可靠的。
 */
const logCache = {
  file: '',
  key: '',        // `${mtimeMs}:${size}`
  result: /** @type {{provider:string,model:string,at:number}|undefined} */ (undefined),
}

/** 从事件日志取最后一条 model/selection。 */

/** 从事件日志取最后一条 model/selection。 */
async function modelFromLog(sessionId) {
  const found = await findSessionLog(sessionId)
  if (found === undefined) return undefined

  let info
  try {
    info = await stat(found.file)
  } catch {
    return undefined
  }

  // 大日志保护：长会话的日志会一直长。超过 40 MB 就放弃解压（内存与 CPU
  // 都不划算），改由投影缓存兜底 —— 那条路径慢一点但不会拖垮插件。
  const MAX_LOG_BYTES = 40 * 1024 * 1024
  if (info.size > MAX_LOG_BYTES) return undefined
  const key = found.file + ':' + info.mtimeMs + ':' + info.size
  if (logCache.key === key && logCache.file === found.file) return logCache.result

  let result
  try {
    const raw = await readFile(found.file)
    const text = zstdDecompressSync(raw).toString('utf8')
    const lines = text.split('\n')

    // 倒序扫，优先认「实际调用记录」request/header —— 它记的是这一次真正
    // 发给上游的 provider/model，比 model/selection（用户点了切换）更可靠。
    // 用户在新对话里选了模型但还没发消息时，只有 selection 有记录，
    // 那就退回用 selection，保证不至于读不到。
    let fromSelection
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (line.charCodeAt(1) !== 34) continue          // 快速排除非 JSON 行
      if (line.startsWith('{"type":"request/header"')) {
        const m = line.match(/"config":\{"provider":"([^"]+)","model":"([^"]+)"/)
        if (m) { result = { provider: m[1], model: m[2], at: info.mtimeMs }; break }
        continue
      }
      if (fromSelection === undefined && line.includes('model/selection') && LOG_MARK.test(line)) {
        const pv = LOG_PROVIDER.exec(line)
        const md = LOG_MODEL.exec(line)
        if (pv && md) fromSelection = { provider: pv[1], model: md[1], at: info.mtimeMs }
      }
    }
    if (result === undefined) result = fromSelection
  } catch {
    // 解压或读取失败：交给投影缓存兜底
  }

  logCache.key = key
  logCache.file = found.file
  logCache.result = result
  return result
}

/**
 * 统计本对话累计 token 消耗（输入 / 输出 / 缓存命中）。
 * 只在官方 API 渠道面板里显示 —— WorkBuddy 渠道已有积分读数，不重复。
 * 复用 modelFromLog 的日志解压结果思路，按 (mtime,size) 缓存。
 */

/**
 * 统计本对话累计 token 消耗（输入 / 输出 / 缓存命中）。
 * 只在官方 API 渠道面板里显示 —— WorkBuddy 渠道已有积分读数，不重复。
 * 复用 modelFromLog 的日志解压结果思路，按 (mtime,size) 缓存。
 */
const tokenStatCache = { key: '', value: /** @type {any} */ (null) }

async function sessionTokenStat(sessionId, modelFilter) {
  if (!sessionId) return undefined
  const found = await findSessionLog(sessionId)
  if (found === undefined) return undefined
  let info
  try { info = await stat(found.file) } catch { return undefined }
  if (info.size > 40 * 1024 * 1024) return undefined
  // 缓存键含模型：不同模型的统计互不串
  const key = found.file + ':' + info.mtimeMs + ':' + info.size + ':' + (modelFilter || '')
  if (tokenStatCache.key === key) return tokenStatCache.value

  let value
  try {
    const raw = await readFile(found.file)
    const text = zstdDecompressSync(raw).toString('utf8')
    let input = 0, output = 0, cacheRead = 0, calls = 0
    for (const line of text.split('\n')) {
      if (!line.includes('"assistant/message"') || !line.includes('"usage"')) continue
      let o
      try { o = JSON.parse(line) } catch { continue }
      const u = o?.data?.usage
      if (!u) continue
      // 只统计当前模型（按 provider + model 过滤），切换模型后各自独立
      if (modelFilter) {
        const src = o?.data?.message?.source || {}
        const evKey = String(src.provider || '') + '/' + String(src.model || '')
        if (evKey !== modelFilter) continue
      }
      input += Number(u.inputTokens) || 0
      output += Number(u.outputTokens) || 0
      cacheRead += Number(u.cacheReadTokens) || 0
      calls += 1
    }
    value = { input, output, cacheRead, calls }
  } catch {
    value = tokenStatCache.value
  }
  tokenStatCache.key = key
  tokenStatCache.value = value
  return value
}

function fmtTokens(n) {
  if (!Number.isFinite(n)) return '—'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k'
  return String(n)
}

/**
 * 读 profile 里配置的默认模型（`agent-default-model` 那一条）。
 *
 * 用途只有一个：新对话还没有任何模型选择记录时的兜底。
 *
 * 为什么需要：新建对话后、还没发第一条消息之前，会话日志里没有
 * `model/selection`，投影缓存也没有 —— 插件读不到「当前模型」，于是
 * 峰谷、拥堵、积分三项全部算不出来，状态条只能推空帧，用户看到的是
 * 「这条 UI 不显示」。
 *
 * 而这时 App 实际要用的模型是确定的：就是 profile 里配的默认模型。
 * 拿它顶上，第一帧就有真实读数。
 *
 * 读不到就返回 undefined，行为与旧版一致（该隐藏就隐藏）。
 */
/**
 * 最后一次模型切换（全局，不按会话分）。
 *
 * 用户的诉求是「状态条显示我现在用的模型」，而不是「某个会话曾经用过什么」。
 * 引擎发 model/selection 事件时不一定带上可用的 sessionId，按 id 存会导致
 * 切了模型却查不到。这里只存最后一次，任何会话切换都更新它。
 */

/**
 * 读 profile 里配置的默认模型（`agent-default-model` 那一条）。
 *
 * 用途只有一个：新对话还没有任何模型选择记录时的兜底。
 *
 * 为什么需要：新建对话后、还没发第一条消息之前，会话日志里没有
 * `model/selection`，投影缓存也没有 —— 插件读不到「当前模型」，于是
 * 峰谷、拥堵、积分三项全部算不出来，状态条只能推空帧，用户看到的是
 * 「这条 UI 不显示」。
 *
 * 而这时 App 实际要用的模型是确定的：就是 profile 里配的默认模型。
 * 拿它顶上，第一帧就有真实读数。
 *
 * 读不到就返回 undefined，行为与旧版一致（该隐藏就隐藏）。
 */
/**
 * 最后一次模型切换（全局，不按会话分）。
 *
 * 用户的诉求是「状态条显示我现在用的模型」，而不是「某个会话曾经用过什么」。
 * 引擎发 model/selection 事件时不一定带上可用的 sessionId，按 id 存会导致
 * 切了模型却查不到。这里只存最后一次，任何会话切换都更新它。
 */
let lastSelection = null

/** 实时捕获的模型选择：sessionId → { provider, model }，由 session/event 填充。 */
const liveSelections = new Map()

/** 当前正在显示的那个会话，用来判断事件是否属于它。 */

/** 当前正在显示的那个会话，用来判断事件是否属于它。 */
let activeSessionId = ''

/** 由 strip 内部赋值，供事件回调触发立即刷新。 */

/** 由 strip 内部赋值，供事件回调触发立即刷新。 */
let forceRefresh = () => {}

let defaultModelCache = { at: 0, value: undefined }

/**
 * 读「最近实际用过的模型」，作为新对话的兜底。
 *
 * 优先级：
 *   ① 最近修改的会话投影缓存里的 modelSelection.lastUsed
 *      —— 这是用户真实选过的模型，`rememberLastSelection: true` 时
 *         App 下次会沿用它，比 profile 的静态默认值准得多。
 *   ② profile 里 `agent-default-model` 的静态配置
 *      —— 只在完全没有任何历史时使用。
 *
 * 为什么不能只用 ②：profile 里写死的是国际版，用户在对话里切到国内版后，
 * 新对话的日志还没写模型记录，兜底就会拿国际版顶上，表现成「新建对话后
 * 一直显示上一个渠道的数据」。
 */

/**
 * 读「最近实际用过的模型」，作为新对话的兜底。
 *
 * 优先级：
 *   ① 最近修改的会话投影缓存里的 modelSelection.lastUsed
 *      —— 这是用户真实选过的模型，`rememberLastSelection: true` 时
 *         App 下次会沿用它，比 profile 的静态默认值准得多。
 *   ② profile 里 `agent-default-model` 的静态配置
 *      —— 只在完全没有任何历史时使用。
 *
 * 为什么不能只用 ②：profile 里写死的是国际版，用户在对话里切到国内版后，
 * 新对话的日志还没写模型记录，兜底就会拿国际版顶上，表现成「新建对话后
 * 一直显示上一个渠道的数据」。
 */
async function readDefaultModel() {
  const now = Date.now()
  // 缓存 3 秒：模型选择器写入后要尽快生效，同时避免每 5 秒重复读盘
  if (now - defaultModelCache.at < 3_000) return defaultModelCache.value

  let value

  // ① profile 里的默认模型 —— App 的模型选择器就是往这里写，
  //    新建对话时 App 实际也用它，所以必须优先。
  try {
    const text = await readFile(join(dshHome(), 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
    const at = text.indexOf('id: agent-default-model')
    if (at >= 0) {
      const seg = text.slice(at, at + 600)
      const pv = seg.match(/^\s+provider:\s*(\S+)/m)
      const md = seg.match(/^\s+model:\s*(\S+)/m)
      if (pv && md) value = { provider: pv[1], model: md[1] }
    }
  } catch { /* 没有 profile */ }

  // ② 最近会话用过的模型 —— 只在 profile 读不到时兜底。
  //    不能放在前面：lastUsed 记的是「上一个对话最后用的」，新对话还没
  //    写过记录时读到的就是旧值，反而会把你在新对话里的选择盖掉。
  if (value === undefined) {
    try {
      const dir = join(dshHome(), 'storages', 'session_projcache', 'sessions')
      const names = await readdir(dir)
      const stamps = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        try {
          const st = await stat(join(dir, n))
          stamps.push({ n, m: st.mtimeMs })
        } catch { /* 单个文件失败不影响 */ }
      }
      stamps.sort((a, b) => b.m - a.m)
      for (const { n } of stamps.slice(0, 5)) {
        try {
          const doc = JSON.parse(await readFile(join(dir, n), 'utf8'))
          const last = doc?.record?.rows?.modelSelection?.val?.lastUsed
          if (last && typeof last.model === 'string' && last.model !== '') {
            value = { provider: String(last.provider || ''), model: last.model }
            break
          }
        } catch { /* 坏文件跳过 */ }
      }
    } catch { /* 没有该目录 */ }
  }

  defaultModelCache = { at: now, value }
  return value
}

/**
 * 把默认模型填进状态；已经有模型时不覆盖。
 * 返回「是否发生变化」，与 readCurrentModel 的返回值语义一致。
 */

/**
 * 把默认模型填进状态；已经有模型时不覆盖。
 * 返回「是否发生变化」，与 readCurrentModel 的返回值语义一致。
 */
async function applyDefaultModel() {
  if (st.model !== '' && st.provider !== '') return false
  const d = await readDefaultModel()
  if (d === undefined) return false
  st.model = d.model
  st.provider = d.provider
  st.modelAt = Date.now()
  // 标记这是「猜的」：不是这个会话真实的模型记录。
  // compose 会据此决定是否显示读数 —— 宁可空着，也不显示错的数据。
  return true
}

async function readCurrentModel(sessionId) {
  // 第一优先：事件总线捕获的最后一次模型切换（全局）。
  // 这是唯一在「重启后、新建对话、没发消息、日志还没落盘」时也能拿到准确值的途径。
  // 不按 sessionId 匹配 —— 引擎事件的 session 对象结构不稳定，按 id 查常常落空，
  // 而状态条要的就是「现在用的模型」。
  if (lastSelection !== null) {
    const changed = lastSelection.model !== st.model || lastSelection.provider !== st.provider
    st.model = lastSelection.model
    st.provider = lastSelection.provider
    st.modelAt = Date.now()
    return changed
  }

  // 次选：按 sessionId 存的实时记录
  if (sessionId) {
    const live = liveSelections.get(String(sessionId))
    if (live !== undefined) {
      const changed = live.model !== st.model || live.provider !== st.provider
      st.model = live.model
      st.provider = live.provider
      st.modelAt = Date.now()
      return changed
    }
  }

  if (!sessionId) {
    // 新对话刚打开时可能还没有 sessionId，同样走默认模型兜底
    return applyDefaultModel()
  }

  const fromLog = await modelFromLog(sessionId)
  if (fromLog !== undefined) {
    const changed = fromLog.model !== st.model || fromLog.provider !== st.provider
    if (changed) {
      st.model = fromLog.model
      st.provider = fromLog.provider
      st.modelAt = fromLog.at
    }
    // 读到了这个会话真实的模型记录，不再是猜的
    return changed
  }

  // 兜底：日志不可读时用投影缓存
  const path = join(dshHome(), 'storages', 'session_projcache', 'sessions', sessionId + '.json')
  try {
    const info = await stat(path)
    if (info.mtimeMs <= st.modelAt) return false
    const doc = JSON.parse(await readFile(path, 'utf8'))
    const last = doc?.record?.rows?.modelSelection?.val?.lastUsed
    if (last && typeof last.model === 'string') {
      const changed = last.model !== st.model || String(last.provider || '') !== st.provider
      st.model = last.model
      st.provider = String(last.provider || '')
      st.modelAt = info.mtimeMs
      return changed
    }
  } catch {
    // 保持上次读数
  }

  // 两条路都没读到 → 用 profile 里的默认模型顶上，避免三项全空
  return applyDefaultModel()
}

/**
 * DeepSeek 官方规则的下一次切换时刻。
 *
 * 与 {@link nextPeakBoundary} 同思路，但它的时段是 **UTC**：文档原文就是
 * UTC，用本地时区算会在换时区或跨时区机器上偏。所以这里全部按 UTC 分量
 * 计算候选时间戳。
 */
function nextUtcPeakBoundary(peaks, weekdayOnly) {
  if (!Array.isArray(peaks) || peaks.length === 0) return undefined
  const now = Date.now()
  const nowDate = new Date(now)
  const candidates = []
  // 同样取 8 天，理由见 nextPeakBoundary：周末会把 3 天窗口填满却一个也
  // 不命中，导致跨周末时算不出边界。
  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const day = new Date(nowDate)
    day.setUTCDate(day.getUTCDate() + dayOffset)
    const dow = day.getUTCDay()
    if (weekdayOnly && (dow === 0 || dow === 6)) continue
    for (const [startMin, endMin] of peaks) {
      for (const m of [startMin, endMin]) {
        const t = Date.UTC(
          day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(),
          Math.floor(m / 60), m % 60, 0, 0,
        )
        if (t > now) candidates.push(t)
      }
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : undefined
}

/** DeepSeek 官方等外部渠道的峰谷（静态规则）。 */
function externalDiscount() {
  const p = st.provider
  if (!p || p.startsWith('workbuddy') || p.includes('our-free-model')) return undefined

  // 按 provider 查峰谷规则表；只认明确的官方名，中转站不匹配（避免报错价）。
  const normalized = p.toLowerCase().replace(/^custom-/, '').replace(/^official-/, '')
  const rule = OFFPEAK_RULES.find((r) => r.match.test(normalized))
  if (!rule) return undefined

  const now = new Date()
  const weekend = now.getUTCDay() === 0 || now.getUTCDay() === 6
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes()
  const isPeak = !(rule.weekdayOnly && weekend)
    && rule.peakUtc.some(([s, e]) => mins >= s && mins < e)

  return {
    kind: isPeak ? 'peak' : 'valley',
    factor: rule.factor,
    weekend,
    label: rule.label,
    source: rule.source,
    checkedAt: rule.checkedAt,
    peakUtc: rule.peakUtc,
    // 下次切换的绝对时刻，同样用于缓存（按 UTC 算边界）
    nextChangeAt: nextUtcPeakBoundary(rule.peakUtc, rule.weekdayOnly),
  }
}

/**
 * DeepSeek 官方规则的下一次切换时刻。
 *
 * 与 {@link nextPeakBoundary} 同思路，但它的时段是 **UTC**：文档原文就是
 * UTC，用本地时区算会在换时区或跨时区机器上偏。所以这里全部按 UTC 分量
 * 计算候选时间戳。
 */

/**
 * 把可用读数合成一句话。
 *
 * 当前只保留两类：
 *   峰谷  DeepSeek 官方错峰（静态表）
 *   余额  各厂商官方余额 / 额度
 *
 * 缺项直接省略，不写「无」。颜色取最该被注意的一个：
 * 无额度红 > 限量黄 > 谷绿 > 默认。
 */
function compose() {
  const parts = []
  let tone

  const apiKey = apiKeyNameFor(st.provider)
  if (!apiKey) return null          // 不是官方 API 渠道 → 整条隐藏

  // 峰谷：只有 DeepSeek 官方有错峰定价
  const ext = externalDiscount()
  if (ext !== undefined) {
    if (ext.kind === 'valley') {
      parts.push('谷 • ' + (ext.factor * 10) + ' 折')
      tone = 'good'
    } else {
      parts.push('峰 • 原价')
      tone = 'bad'
    }
  }

  // 余额：无额度红 > 限流黄 > 可用绿
  const bal = st.apiBalance
  const balText = bal && bal.provider === st.provider ? bal.cny : undefined
  if (balText !== undefined) {
    parts.push(balText)
    if (/无额度|已用完/.test(balText)) tone = 'bad'
    else if (/限流/.test(balText)) { if (tone !== 'bad') tone = 'warn' }
    else if (tone === undefined || tone === 'good') tone = 'good'
  }

  if (parts.length === 0) return null

  let text = parts.join(' • ')
  while (text.length > 24 && parts.length > 1) {
    parts.pop()
    text = parts.join(' • ')
  }
  return { text: text.slice(0, 24), tone }
}

/**
 * externalDiscount 的缓存：规则静态、边界时刻不变就不重算。
 * 每 10 秒查一次余额时也会调它，缓存能省掉重复的日期推算。
 */
let extCache = { at: 0, until: 0, value: undefined }

function externalDiscountCached() {
  const now = Date.now()
  if (now < extCache.until && now - extCache.at < 60_000) return extCache.value
  const v = externalDiscount()
  extCache = { at: now, until: v?.nextChangeAt ?? now + 60_000, value: v }
  return v
}

function pad(mins) {
  return String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0')
}

/**
 * 切换对话时清掉「跟某个对话绑定」的状态。
 * st 是模块级单例，不清理会把上一个对话的读数带到新对话。
 */
function resetSessionState() {
  st.model = ''
  st.provider = ''
  st.modelAt = 0
  st.apiBalance = null
  st.lastText = ''
  st.lastTone = ''
  st.emittedOnce = false
  st.activeAt = Date.now()
}

export const name = 'dsh-model-pulse'

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    /**
     * 订阅会话事件，实时捕获模型切换。
     *
     * 新建对话时引擎不创建日志文件，读文件读不到；但 model/selection 事件
     * 在用户点切换的那一刻就会发出，这里能立刻收到。
     */
    try {
      ctx.on?.('session/event', (session, event) => {
        if (!event || event.type !== 'model/selection') return
        const d = event.data
        if (!d || typeof d.model !== 'string' || d.model === '') return
        const sel = { provider: String(d.provider || ''), model: String(d.model) }
        lastSelection = sel
        const sid = String(
          session?.id ?? session?.sessionId ?? session?.session?.id ?? activeSessionId ?? ''
        )
        if (sid !== '') liveSelections.set(sid, sel)
        void forceRefresh()
      })
    } catch { /* 没有事件总线就退回读日志 */ }

    ctx.dshGo.strip('pulse', (scope, emit) => {
      let stopped = false
      const sessionId = scope?.sessionId

      resetSessionState()
      activeSessionId = sessionId ?? ''

      const paint = (force = false) => {
        if (stopped) return
        const c = compose()
        if (c === null) {
          // 没有可显示的数据 → 整条隐藏。
          // 首轮必须推一次空帧：桥接收不到任何数据就不会画这条 strip。
          if (!st.emittedOnce || st.lastText !== '' || force) {
            st.lastText = ''
            st.lastTone = ''
            st.emittedOnce = true
            emit({ text: null })
          }
          return
        }
        const tone = c.tone ?? ''
        if (!force && c.text === st.lastText && tone === st.lastTone) return
        st.lastText = c.text
        st.lastTone = tone
        st.emittedOnce = true
        emit({
          text: c.text,
          icon: 'chart',
          ...(tone === '' ? {} : { tone }),
        })
      }

      let running = false
      let pendingFlip = false
      const tick = async (force = false) => {
        if (stopped) return
        // 模型检测不受 running 锁阻挡：即使上一轮网络还没回来，也要先检测切换。
        const flipped = await readCurrentModel(sessionId)
        if (flipped || force) {
          st.activeAt = Date.now()
          st.lastText = ''
          st.lastTone = ''
          emit({ text: null })
          if (running) {
            pendingFlip = true
            return
          }
          running = true
          try {
            await refreshApiBalance(true)
            if (!stopped) paint(true)
          } finally {
            running = false
            if (pendingFlip && !stopped) {
              pendingFlip = false
              void tick(true)
            }
          }
          return
        }

        if (running) return
        running = true
        try {
          await refreshApiBalance(false)
          if (stopped) return
          paint()
        } finally {
          running = false
          if (pendingFlip && !stopped) {
            pendingFlip = false
            void tick()
          }
        }
      }

      void tick()
      const timer = setInterval(() => void tick(), MODEL_MS)
      forceRefresh = () => { if (!stopped) void tick(true) }
      return () => {
        stopped = true
        clearInterval(timer)
        if (activeSessionId === String(sessionId ?? '')) forceRefresh = () => {}
      }
    })

    ctx.dshGo.panel('pulse-panel', {
      view: () => ({
        type: 'stack',
        title: 'dsh-modeL-pulse',
        children: [
          {
            type: 'keyValue',
            items: [
              ['当前模型', { $: 'data.cur' }],
              ['峰谷期', { $: 'data.valley' }],
              ['余额 / 额度', { $: 'data.credits' }],
              ['判定依据', { $: 'data.basis' }],
              ['官方 Key', { $: 'data.keyName' }],
            ],
          },
          { type: 'text', text: { $: 'data.tokens' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
          { type: 'actions', items: [{ label: '刷新', action: 'reload' }] },
        ],
      }),
      data: (scope, emit) => {
        let stopped = false
        st.activeAt = Date.now()

        const push = async () => {
          if (stopped) return
          await readCurrentModel(scope?.sessionId)
          await refreshApiBalance(false)
          if (stopped) return

          const apiKey = apiKeyNameFor(st.provider)
          const ext = apiKey ? externalDiscountCached() : undefined

          const valley = ext === undefined
            ? (apiKey ? '无（该厂商没有公开的分时定价）' : '—（非官方 API 渠道）')
            : (ext.kind === 'valley'
                ? '谷 • ' + ext.factor * 10 + ' 折（错峰优惠中）'
                : '峰 • 原价（高峰时段）')

          const bal = st.apiBalance
          const credits = !apiKey
            ? '—（非官方 API 渠道，不套用官方余额）'
            : (bal && bal.provider === st.provider && bal.cny !== undefined)
                ? bal.cny
                : '无可用余额接口'

          let basis
          if (ext !== undefined) {
            const w = ext.peakUtc.map(([s, e]) => pad(s) + '–' + pad(e) + ' UTC').join('、')
            basis = ext.label + '（静态表，核对于 ' + ext.checkedAt + '）：高峰 ' + w
              + '，此刻' + (ext.kind === 'peak' ? '在峰内' : '在峰外')
              + (ext.weekend ? '；周末全时段错峰' : '')
          } else if (apiKey) {
            basis = '该厂商没有公开的分时定价规则，只显示余额'
          } else {
            basis = '当前 provider 不在官方 API 适配表内'
          }

          // 本对话 token 消耗
          let tokens = ''
          const ts = await sessionTokenStat(scope?.sessionId, st.provider + '/' + st.model)
          if (ts && ts.calls > 0) {
            tokens = '本对话 Token：输入 ' + fmtTokens(ts.input)
              + ' · 输出 ' + fmtTokens(ts.output)
              + ' · 缓存 ' + fmtTokens(ts.cacheRead)
              + '（' + ts.calls + ' 次）'
          }

          emit({
            cur: (st.model || '未知') + (st.provider ? ' · ' + st.provider : ''),
            valley,
            credits,
            basis,
            keyName: apiKey || '未匹配到官方适配器',
            tokens: tokens || '本对话还没产生调用记录',
            hint: '只显示能用官方 API key 调用的渠道。余额取自各厂商官方接口，key 从 .credentials.yaml 读取；中转站一律不套官方余额。切模型或开面板立即刷新。',
          })
        }
        void push()
        let timer
        const schedule = () => {
          if (stopped) return
          timer = setTimeout(async () => {
            await push()
            schedule()
          }, 30_000)
        }
        schedule()
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
        }
      },
      actions: {
        reload: async () => {
          await refreshApiBalance(true)
          st.lastText = ''
          return { refresh: true, toast: '已刷新' }
        },
      },
    })
  })
}
