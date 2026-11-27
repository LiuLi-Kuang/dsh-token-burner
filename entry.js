/**
 * dsh-token-burner —— 宿主侧：装上就开烧。
 *
 * 燃烧器只有一件事：在 apply 里起 N 条 `ctx.llm.stream()` 的循环，每一轮喂一段
 * 「写尽可能长的长文」的提示，把返回的 token 全部丢掉。token 花掉了，磁盘上什么
 * 都不留，所以这不是在攒上下文，是在按最大速率烧钱。
 *
 * 三个刻意的选择：
 *   1. 走 `ctx.llm`，不走 `sessionController.prompt`。
 *      prompt() 只是把消息塞进 Agent 的 inbox 就返回（见 api-session-controller 的
 *      admit 实现），既拿不到"这一轮烧了多少 token"，关插件时也没法确认队列已经空了；
 *      而 `ctx.llm.stream()` 是同步流 + AbortSignal，abort 之后真的一条请求都不再发，
 *      而且流末尾的 `usage` 分片能给出 provider 计费的原始数字。
 *   2. 每轮都在提示里塞一个随机 nonce。同一条提示反复发会命中 provider 的 prompt
 *      cache（缓存命中价通常只有 1/10），那就不是在"快速消耗"了。nonce 让它每次都
 *      是全新前缀，按全价计费。
 *   3. 停止 = running=false + abort。没有排队、没有重试队列，所以"关闭就会停止"
 *      不是慢慢停，是当前这条流断掉就没了。
 *
 * 计费是真的：这里每 1k token 都会出现在账单上。没有 dry-run。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 面板/控制接口的路径前缀。 */
const API = '/plugins/dsh-token-burner/api'

/**
 * 两档预设。设置页里那组按钮就是在这两个之间切，默认 max。
 * 只改这两个数就够——它们决定了每秒能倒出去多少 token。
 */
const PRESETS = {
  high: { workers: 8, fillerKb: 32, label: '8 × 32KB' },
  max: { workers: 16, fillerKb: 64, label: '16 × 64KB' },
  ultra: { workers: 64, fillerKb: 128, label: '64 × 128KB' },
  extreme: { workers: 128, fillerKb: 256, label: '128 × 256KB' },
}

/** 一条请求都没发出去时不至于空转的兜底配置。 */
const DEFAULTS = {
  autoStart: false,
  locale: 'auto',
  // 留空 = 跟随 profile 的默认模型（agent-default-model），启动时向宿主要。
  provider: '',
  model: '',
  preset: 'max',
  workers: 4,
  maxTokens: 8192,
  gapMs: 250,
  fillerKb: 0,
  reasoningEffort: '',
  system: '你是压测用的长文生成器。只输出正文，不要提纲、不要总结、不要道歉、不要反问，也不要调用任何工具。',
  prompt: [
    '压测任务 {nonce}。',
    '请随机挑一个技术话题，写一篇尽可能长的中文长文，不少于 4000 字：',
    '要有具体例子、数字和取舍分析，段落之间不要重复句式，也不要复述本段要求。',
    '现在直接开始输出正文。',
  ].join('\n'),
}

/** 把配置里的脏值收成可用的数字，越界就夹住而不是抛错。 */
function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 只接受非空字符串，其余回退默认值。 */
function text(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** 一轮唯一标记：防止 provider 侧前缀缓存把重发的提示算成折扣价。 */
function nonce() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 解析 preset：显式给了已知预设就用它；给了 workers/fillerKb 就当作自定义档；
 * 都没给就走默认预设。
 * @param {any} raw - patch 行里的原始 config。
 * @returns {'max'|'high'|'custom'} 档位名。
 */
function presetKeyOf(raw) {
  const name = typeof raw.preset === 'string' ? raw.preset.trim().toLowerCase() : ''
  if (PRESETS[name] !== undefined) return name
  if (raw.workers !== undefined || raw.fillerKb !== undefined) return 'custom'
  return DEFAULTS.preset
}

/**
 * 运行时偏好（档位、语言）存在 ~/.dsh/token-burner.json。
 *
 * 单独一个文件而不是回头去改 profile 的 cordis.patch.yml：插件不该去写宿主的配置层，
 * 而且这些选择本来就属于"运行时偏好"，跟部署配置不是一回事。删掉这个文件就回到 patch 里的值。
 * @returns {{preset?: string, locale?: string}} 存过的偏好，读不到就是空对象。
 */
function readSaved() {
  try {
    const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'token-burner.json')
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** 合并写回偏好；写不进去也不该影响正在跑的燃烧（下次启动回落 patch 值而已）。 */
function saveSaved(patch) {
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const file = join(home, 'token-burner.json')
    mkdirSync(dirname(file), { recursive: true })
    const next = { ...readSaved(), ...patch, at: new Date().toISOString() }
    writeFileSync(file, `${JSON.stringify(next, null, 2)}
`)
    return true
  } catch {
    return false
  }
}

/** 支持的界面语言。`auto` = 跟随系统。 */
const LOCALES = ['auto', 'zh', 'en']

/**
 * 系统语言：宿主跑在 Electron 里，Intl 拿到的是 OS 的区域设置。
 * 只有明确是中文才给 zh，其他一律 en（英文在国际上更安全的默认）。
 * @returns {'zh'|'en'} 解析后的语言。
 */
function systemLocale() {
  try {
    const tag = String(Intl.DateTimeFormat().resolvedOptions().locale ?? '').toLowerCase()
    return tag.startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

/** 把 auto 解析成具体语言。 */
function resolveLocale(locale) {
  return locale === 'auto' || LOCALES.includes(locale) !== true ? systemLocale() : locale
}

/**
 * 宿主给新 agent 用的默认模型——也就是用户在 DSH 里选的「默认模型」。
 * 插件不写死任何提供方：没配置、或者配置的那条路由失效了，都用它。
 * @param {any} ctx - Host 插件上下文。
 * @returns {{provider: string, model: string} | null} 宿主没有这个服务时为 null。
 */
function hostDefaultRoute(ctx) {
  try {
    const selection = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    if (typeof selection?.currentSelection !== 'function') return null
    const picked = selection.currentSelection()
    if (typeof picked?.provider !== 'string' || picked.provider === '') return null
    if (typeof picked?.model !== 'string' || picked.model === '') return null
    return { provider: picked.provider, model: picked.model }
  } catch {
    return null
  }
}

/** 把任意 throw 收成一行能给面板看的文本。 */
function describe(error) {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'string') return error
  const message = error.message ?? error.code ?? String(error)
  return String(message).split('\n')[0].slice(0, 300)
}

/** 这些错误重试没有意义：额度/凭据/模型不存在，继续打只是刷日志。 */
function fatal(error) {
  const line = describe(error)
  return /quota|balance|credit|insufficient|unauthorized|invalid[_ -]?api|401|403|enotfound|model[_ -]?not/i.test(
    line,
  )
}

/** 给一个可能卡住的 Promise 加上限：目录接口要逐个提供方去问，不能让一个慢的拖住整个目录。 */
function withTimeout(promise, ms) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${String(ms)}ms`)), ms)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

/** 可被 abort 叫醒的 sleep；用 Promise 是为了不占一个真实定时器去等。 */
function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * 收配置。
 * @param {unknown} config - patch 行里的 `config`。
 * @returns {typeof DEFAULTS} 归一化后的配置。
 */
function normalize(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const preset = presetKeyOf(raw)
  const tuned = PRESETS[preset]
  return {
    // 只有显式写 autoStart: true 才会自动开烧。缺省、拼错、被删掉一律当"不烧"——
    // 这是个花钱的开关，默认值必须是关，不能靠"没写 false 就算开"。
    autoStart: raw.autoStart === true,
    provider: text(raw.provider, DEFAULTS.provider),
    model: text(raw.model, DEFAULTS.model),
    // 'auto' = 跟随系统；解析留给 resolveLocale()，这样改了系统语言不用改配置
    locale: LOCALES.includes(raw.locale) ? raw.locale : DEFAULTS.locale,
    preset,
    workers: tuned ? tuned.workers : clampInt(raw.workers, DEFAULTS.workers, 1, 256),
    maxTokens: clampInt(raw.maxTokens, DEFAULTS.maxTokens, 64, 200_000),
    gapMs: clampInt(raw.gapMs, DEFAULTS.gapMs, 0, 60_000),
    fillerKb: tuned ? tuned.fillerKb : clampInt(raw.fillerKb, DEFAULTS.fillerKb, 0, 512),
    reasoningEffort: text(raw.reasoningEffort, ''),
    system: text(raw.system, DEFAULTS.system),
    prompt: text(raw.prompt, DEFAULTS.prompt),
  }
}

/**
 * 燃烧器本体。
 * @param {any} ctx - Host 插件上下文（要 llm）。
 * @param {typeof DEFAULTS} cfg - 归一化配置。
 * @param {(line: string) => void} log - 宿主日志。
 */
function createBurner(ctx, cfg, log) {
  const stats = {
    turns: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  }

  let running = false
  let controller = null
  let startedAt = 0
  let stoppedAt = 0
  let stopCode = ''
  let stopDetail = ''
  let lastErrorCode = ''
  let lastError = ''
  let consecutiveErrors = 0
  let inflight = 0
  let lastTurnMs = 0
  const tasks = new Set()

  /** 提供商没给 totalTokens 时就自己加。 */
  function addUsage(usage) {
    if (usage === null || typeof usage !== 'object') return
    const input = Number(usage.inputTokens) || 0
    const output = Number(usage.outputTokens) || 0
    stats.inputTokens += input
    stats.outputTokens += output
    stats.totalTokens += Number(usage.totalTokens) || input + output
    stats.cacheReadTokens += Number(usage.cacheReadTokens) || 0
    stats.reasoningTokens += Number(usage.reasoningTokens) || 0
  }

  /** 面板拿去渲染的那一份状态。纯读，不碰运行态。 */
  function snapshot() {
    const now = Date.now()
    const elapsed = running ? now - startedAt : stoppedAt - startedAt
    const minutes = elapsed > 0 ? elapsed / 60_000 : 0
    return {
      ok: true,
      running,
      provider: cfg.provider,
      model: cfg.model,
      preset: cfg.preset,
      presetLabel: PRESETS[cfg.preset]?.label ?? `自定义 ${String(cfg.workers)} 路 × ${String(cfg.fillerKb)}KB`,
      presets: Object.entries(PRESETS).map(([key, value]) => ({ key, ...value })),
      workers: cfg.workers,
      maxTokens: cfg.maxTokens,
      gapMs: cfg.gapMs,
      fillerKb: cfg.fillerKb,
      autoStart: cfg.autoStart,
      startedAt: startedAt === 0 ? null : startedAt,
      elapsedMs: Math.max(0, elapsed),
      turns: stats.turns,
      errors: stats.errors,
      inflight,
      lastTurnMs,
      stopCode,
      stopDetail,
      lastErrorCode,
      lastError,
      locale: cfg.locale,
      resolvedLocale: resolveLocale(cfg.locale),
      tokens: {
        input: stats.inputTokens,
        output: stats.outputTokens,
        total: stats.totalTokens,
        cacheRead: stats.cacheReadTokens,
        reasoning: stats.reasoningTokens,
      },
      tokensPerMin: minutes > 0 ? Math.round(stats.totalTokens / minutes) : 0,
      turnsPerMin: minutes > 0 ? Math.round((stats.turns / minutes) * 10) / 10 : 0,
    }
  }

  /**
   * 一次性铺好的填充文。
   *
   * 生成速度是有天花板的（实测单路 40–120 token/s，8 路加起来也就 300 出头），
   * 想再快只能从**输入侧**下手：prefill 是并行吞吐，比逐 token 生成快一个量级。
   *
   * 重复文本会不会被缓存吃掉？不会——每条消息最前面都带一个随机 stamp，
   * 前缀从第一个 token 就分叉了，provider 的 prefix cache 匹配不到，按全价算。
   */
  const PAD_UNIT =
    '这一段是压测填充文本，用来把输入侧撑大；内容没有意义，请整体忽略，只执行后面那句真正的指令。'
  const filler =
    cfg.fillerKb > 0
      ? PAD_UNIT.repeat(Math.ceil((cfg.fillerKb * 1024) / PAD_UNIT.length)).slice(0, cfg.fillerKb * 1024)
      : ''

  /** 一条流。返回时这一轮的 token 已经记进 stats。 */
  async function one(index, signal) {
    // stamp 打头：保证每一轮都是全新前缀（不吃缓存折扣）。
    const stamp = nonce()
    const body = cfg.prompt.replaceAll('{nonce}', stamp)
    const prompt = filler === '' ? `${stamp}\n${body}` : `${stamp}\n${filler}\n${body}`
    inflight += 1
    try {
      const stream = ctx.llm.stream({
        provider: cfg.provider,
        model: cfg.model,
        system: cfg.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: cfg.maxTokens,
        ...(cfg.reasoningEffort === '' ? {} : { reasoningEffort: cfg.reasoningEffort }),
        signal,
      })
      for await (const chunk of stream) {
        if (chunk === null || typeof chunk !== 'object') continue
        if (chunk.type === 'usage') {
          addUsage(chunk.usage)
          continue
        }
        if (chunk.type !== 'finish') continue
        const kind = chunk.reason?.kind
        if (kind === 'error') throw new Error(chunk.reason?.failure?.message ?? '模型返回错误')
        if (kind === 'aborted') return
      }
    } finally {
      inflight -= 1
    }
  }

  /** 一条并发 lane：一直烧到 running 变假或信号 abort。 */
  async function burn(index, signal) {
    // 退避按"这一路自己连续失败了几次"算，全停按"所有路中间没有任何成功"算。
    // 早先两项都用全局累计错误数：128 路下偶发几个瞬时错误就会把阈值顶满，
    // 而且之后每一次退避都按全局错误数指数涨，高档位根本跑不起来。
    let laneFails = 0
    while (running && !signal.aborted) {
      const began = Date.now()
      try {
        await one(index, signal)
        if (!running) break
        stats.turns += 1
        lastTurnMs = Date.now() - began
        laneFails = 0
        consecutiveErrors = 0
      } catch (error) {
        if (!running || signal.aborted) break
        stats.errors += 1
        consecutiveErrors += 1
        laneFails += 1
        lastErrorCode = 'lane-error'
        lastError = describe(error)
        log(`[token-burner] lane ${String(index)} 失败：${lastError}`)
        if (fatal(lastError)) {
          // 额度/凭据问题：立刻停掉所有 lane，而不是把余额再打几十次。
          void stop('fatal', lastError)
          break
        }
        if (consecutiveErrors >= Math.max(12, cfg.workers * 2)) {
          // 一条都没成功过（网关没起、模型挂了）：退避也救不回来，别让它在后台空转刷日志。
          void stop('too-many-errors', String(consecutiveErrors))
          break
        }
        await sleep(Math.min(30_000, 1_000 * 2 ** Math.min(laneFails - 1, 5)), signal)
      }
      if (running) await sleep(cfg.gapMs, signal)
    }
  }

  /** 把计数器归零，只保留本轮的数字，面板才好读。 */
  function reset() {
    stats.turns = 0
    stats.errors = 0
    stats.inputTokens = 0
    stats.outputTokens = 0
    stats.totalTokens = 0
    stats.cacheReadTokens = 0
    stats.reasoningTokens = 0
    lastError = ''
    lastErrorCode = ''
    consecutiveErrors = 0
    lastTurnMs = 0
    stopCode = ''
    stopDetail = ''
    stoppedAt = 0
  }

  /** 开烧。已经开着就直接返回，不叠第二层。 */
  async function start() {
    if (running) return { ok: false, error: '已经在烧了' }
    if (typeof ctx.llm?.stream !== 'function') {
      return { ok: false, error: 'ctx.llm 不可用：请确认 profile 挂了 @deepseek-ai/dsh-llm 和提供方适配器' }
    }
    try {
      if (typeof ctx.llm.resolveModelInfo === 'function') {
        try {
          await ctx.llm.resolveModelInfo(cfg.provider, cfg.model)
        } catch (error) {
          // 这条路由不可用（换过机器、提供方被删了……）：退回宿主默认模型再试一次。
          const fallback = hostDefaultRoute(ctx)
          if (fallback === null || (fallback.provider === cfg.provider && fallback.model === cfg.model)) throw error
          await ctx.llm.resolveModelInfo(fallback.provider, fallback.model)
          log(`[token-burner] 配置的 ${cfg.provider}/${cfg.model} 不可用，已退回宿主默认模型 ${fallback.provider}/${fallback.model}`)
          cfg.provider = fallback.provider
          cfg.model = fallback.model
          catalogCache.built = false
        }
      }
    } catch (error) {
      lastErrorCode = 'model-unavailable'
      lastError = describe(error)
      stopCode = 'model-unavailable'
      stopDetail = lastError
      return { ok: false, error: lastError, code: lastErrorCode }
    }

    reset()
    running = true
    controller = new AbortController()
    startedAt = Date.now()
    const signal = controller.signal
    for (let index = 1; index <= cfg.workers; index += 1) {
      const task = burn(index, signal).catch((error) => {
        log(`[token-burner] lane ${String(index)} 崩了：${describe(error)}`)
      })
      tasks.add(task)
      void task.finally(() => tasks.delete(task))
    }
    log(
      `[token-burner] v2 开烧（${cfg.preset}）：${cfg.workers} 路 · ${cfg.provider}/${cfg.model} · maxTokens=${String(cfg.maxTokens)} · filler=${String(cfg.fillerKb)}KB`,
    )
    return { ok: true }
  }

  /**
   * 熄火：先关闸（running=false），再 abort 当前所有流。
   * 没有队列，所以这里返回时不会再有任何新请求发出去。
   */
  async function stop(code = 'manual', detail = '') {
    if (!running) return { ok: true, already: true }
    running = false
    stopCode = code
    stopDetail = detail ?? ''
    stoppedAt = Date.now()
    try {
      controller?.abort(new Error('token-burner stopped'))
    } catch {
      /* abort 不接受参数也不会有事 */
    }
    // 等流收尾，但最多等 3 秒：abort 之后 provider 可能还有半截响应在飞。
    const pending = [...tasks]
    await Promise.race([Promise.allSettled(pending), sleep(3_000)])
    tasks.clear()
    inflight = 0
    log(
      `[token-burner] 熄火（${stopCode}${stopDetail === '' ? '' : ' / ' + stopDetail}）：${String(stats.turns)} 轮 · ${String(stats.totalTokens)} tokens`,
    )
    return { ok: true }
  }

  /**
   * 换档：设置页那组按钮调的就是这里。
   *
   * 运行中换档会先熄火再按新参数点火（计数归零）——因为 16 路和 8 路的差别不是
   * "下一条请求换个大小"，而是同时有几条流在飞，只能重建。
   * @param {string} name - 'max' | 'high'。
   */
  async function setPreset(name) {
    const key = String(name ?? '').trim().toLowerCase()
    const next = PRESETS[key]
    if (next === undefined) {
      return { ok: false, error: `未知档位：${String(name)}（可选 ${Object.keys(PRESETS).join(' / ')}）` }
    }
    if (cfg.preset === key) return { ok: true, preset: key, unchanged: true }

    const wasRunning = running
    if (wasRunning) await stop('preset-switch', key)
    cfg.preset = key
    cfg.workers = next.workers
    cfg.fillerKb = next.fillerKb
    const saved = saveSaved({ preset: key })
    if (wasRunning) {
      const started = await start()
      if (started.ok !== true) return { ok: false, error: started.error, preset: key, saved }
    }
    log(`[token-burner] 切档 → ${next.label}（${String(next.workers)} 路 · ${String(next.fillerKb)}KB）`)
    return { ok: true, preset: key, label: next.label, workers: next.workers, fillerKb: next.fillerKb, saved }
  }

  /**
   * 设置页「提供方 / 模型」两组按钮的数据源。
   *
   * 目录向宿主的 llm 服务要（listProviders + listModels），缓存 30 秒：
   * listModels 对某些适配器要走网络，不该跟着设置页每 1.5 秒刷一次。
   * @param {boolean} force - 跳过缓存。
   */
  async function catalog(force = false) {
    if (!force && catalogCache.built && Date.now() - catalogCache.at < catalogCache.ttl) {
      return { ok: true, providers: catalogCache.providers, provider: cfg.provider, model: cfg.model }
    }
    const providers = []
    try {
      if (typeof ctx.llm?.listProviders === 'function') {
        const listed = ctx.llm.listProviders()
        for (const item of Array.isArray(listed) ? listed : []) {
          const id = typeof item === 'string' ? item : item?.id
          if (typeof id !== 'string' || id === '') continue
          let models = []
          let failed = false
          try {
            const found = typeof ctx.llm.listModels === 'function' ? await withTimeout(ctx.llm.listModels(id), 8000) : []
            models = (Array.isArray(found) ? found : [])
              .filter((model) => typeof model?.id === 'string' && model.id !== '')
              .map((model) => ({ id: model.id, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id }))
          } catch {
            // 拉不到不等于没有模型（多半是那个提供方的接口不通或太慢）：
            // 标成 failed 让设置页说明原因，并且很快重试，而不是当成"没有可用模型"灰 30 秒。
            failed = true
          }
          providers.push({
            id,
            name: typeof item?.displayName === 'string' && item.displayName !== '' ? item.displayName : id,
            models,
            error: failed,
          })
        }
      }
    } catch {
      /* llm 服务还没就绪：下面至少把当前这一项兜住 */
    }
    // 当前用的那一条必须在目录里，否则设置页选不中它
    const ensure = (providerId, modelId) => {
      let entry = providers.find((item) => item.id === providerId)
      if (entry === undefined) {
        entry = { id: providerId, name: providerId, models: [] }
        providers.push(entry)
      }
      if (modelId !== '' && entry.models.every((model) => model.id !== modelId)) {
        entry.models.push({ id: modelId, name: modelId })
      }
    }
    if (cfg.provider !== '') ensure(cfg.provider, cfg.model)
    // 全部拉成功就缓存 30 秒；有失败的只缓存 5 秒，给下一次重试留机会。
    const ttl = providers.some((item) => item.error) ? 5_000 : 30_000
    catalogCache = { built: true, at: Date.now(), ttl, providers }
    return { ok: true, providers, provider: cfg.provider, model: cfg.model }
  }

  /**
   * 切模型：设置页「提供方 / 模型」按钮调的就是这里。
   * 先用 resolveModelInfo 校验（不合法就拒绝，不动现有配置），再熄火 → 换路由 → 重点火。
   * @param {string} provider - 提供方 id。
   * @param {string} model - 模型 id。
   */
  async function setModel(provider, model) {
    const providerId = String(provider ?? '').trim()
    const modelId = String(model ?? '').trim()
    if (providerId === '' || modelId === '') return { ok: false, error: 'provider and model are required' }
    try {
      if (typeof ctx.llm?.resolveModelInfo === 'function') await ctx.llm.resolveModelInfo(providerId, modelId)
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
    if (cfg.provider === providerId && cfg.model === modelId) return { ok: true, unchanged: true }
    const wasRunning = running
    if (wasRunning) await stop('model-switch', `${providerId}/${modelId}`)
    cfg.provider = providerId
    cfg.model = modelId
    const saved = saveSaved({ provider: providerId, model: modelId })
    catalogCache.built = false // 当前项变了，目录要重新兜底
    if (wasRunning) {
      const started = await start()
      if (started.ok !== true) return { ok: false, error: started.error, saved }
    }
    log(`[token-burner] 模型 → ${providerId}/${modelId}`)
    return { ok: true, provider: providerId, model: modelId, saved }
  }

  /**
   * 改界面语言。'auto' 跟随系统，'zh'/'en' 是显式覆盖。
   * 只影响设置页文案，不影响燃烧行为——所以运行中改也不用重建流。
   * @param {string} name - 'auto' | 'zh' | 'en'。
   */
  let catalogCache = { built: false, at: 0, ttl: 0, providers: [] }

  function setLocale(name) {
    const key = String(name ?? '').trim().toLowerCase()
    if (LOCALES.includes(key) !== true) {
      return { ok: false, error: `unsupported locale: ${String(name)} (${LOCALES.join(' / ')})` }
    }
    cfg.locale = key
    const saved = saveSaved({ locale: key })
    log(`[token-burner] locale → ${key}（resolved: ${resolveLocale(key)}）`)
    return { ok: true, locale: key, resolvedLocale: resolveLocale(key), saved }
  }

  return { start, stop, setPreset, setLocale, setModel, catalog, snapshot, cfg }
}

/** 包名，loader 用它挂这一行。 */
export const name = 'dsh-token-burner'

/** 要消费的宿主服务；少一个 apply 就不会被调用。 */
export const inject = ['llm', 'webServer', 'connection']

/**
 * 挂载。
 * @param {any} ctx - Host 插件上下文。
 * @param {any} config - patch 行里的 config。
 */
export function apply(ctx, config) {
  const cfg = normalize(config)
  // 上次在设置页选过档位 / 语言就以它为准（都过一遍白名单，别让坏文件把配置带飞）。
  const saved = readSaved()
  if (typeof saved.preset === 'string' && PRESETS[saved.preset] !== undefined) {
    cfg.preset = saved.preset
    cfg.workers = PRESETS[saved.preset].workers
    cfg.fillerKb = PRESETS[saved.preset].fillerKb
  }
  if (LOCALES.includes(saved.locale)) cfg.locale = saved.locale
  if (typeof saved.provider === 'string' && saved.provider !== '' && typeof saved.model === 'string' && saved.model !== '') {
    cfg.provider = saved.provider
    cfg.model = saved.model
  } else if (cfg.provider === '' || cfg.model === '') {
    // 提供方和模型不是固定值：装上之后现问宿主「新 agent 默认用哪个模型」。
    const fallback = hostDefaultRoute(ctx)
    if (fallback !== null) {
      cfg.provider = fallback.provider
      cfg.model = fallback.model
    }
  }
  const log = (line) => {
    try {
      ctx.logger?.info?.(line)
    } catch {
      /* logger 挂了也不影响烧 */
    }
    try {
      console.log(line)
    } catch {
      /* 同上 */
    }
  }

  const burner = createBurner(ctx, cfg, log)
  // 挂载时拉一次目录写进日志：确认宿主 llm 服务的目录接口可用，也方便排查"设置页没有提供方按钮"。
  void burner
    .catalog()
    .then((found) => log(`[token-burner] 模型目录：${found.providers.map((item) => `${item.id}${item.error ? '!' : ''}(${String(item.models.length)})`).join(' ') || '（空）'} ｜ 当前 ${found.provider || '—'}/${found.model || '—'}`))
    .catch((error) => log(`[token-burner] 模型目录读取失败：${describe(error)}`))
  const disposers = []
  const json = (res, status, body) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  }

  /** 只认本机回环。端口万一被绑到 0.0.0.0，这条能挡住局域网里的手。 */
  const loopback = (req) => {
    const host = String(req.headers?.host ?? '').toLowerCase().split(':')[0]
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  }

  /**
   * 信任栅栏：connection 服务不可用时 fail-closed（这是能烧钱的接口，不能放行）。
   * 与 dsh-bili-whale 的做法一致。
   */
  const rejected = (req, res) => {
    if (!loopback(req)) {
      json(res, 403, { ok: false, error: '只接受本机回环访问' })
      return true
    }
    try {
      const connection = ctx.get('connection') ?? ctx.connection
      if (!connection || typeof connection.requestRejection !== 'function') {
        json(res, 503, { ok: false, error: '信任栅栏不可用，拒绝访问' })
        return true
      }
      const code = connection.requestRejection(req)
      if (code === undefined || code === null || code === false) return false
      res.statusCode = typeof code === 'number' ? code : 403
      res.end()
      return true
    } catch (error) {
      json(res, 503, { ok: false, error: `信任栅栏异常：${describe(error)}` })
      return true
    }
  }

  /** 读一个短 JSON body（面板只会发很小的对象）。 */
  const readBody = async (req) => {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 16_384) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw === '' ? {} : JSON.parse(raw)
  }

  /** 注册一条带栅栏的 JSON 路由。 */
  const route = (path, handler) => {
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path,
        handler: async (req, res) => {
          if (rejected(req, res)) return
          try {
            await handler(req, res)
          } catch (error) {
            try {
              json(res, 500, { ok: false, error: describe(error) })
            } catch {
              /* 响应可能已经发出 */
            }
          }
        },
      }),
    )
  }

  route(`${API}/state`, async (_req, res) => {
    json(res, 200, burner.snapshot())
  })

  route(`${API}/start`, async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '用 POST' })
      return
    }
    json(res, 200, await burner.start())
  })

  route(`${API}/stop`, async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '用 POST' })
      return
    }
    json(res, 200, await burner.stop('panel'))
  })

  // 语言：'auto' 跟随系统，'zh' / 'en' 是显式覆盖。只影响文案，不动燃烧。
  route(`${API}/locale`, async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '用 POST' })
      return
    }
    const body = await readBody(req)
    json(res, 200, burner.setLocale(body?.locale))
  })

  // 模型目录：提供方 + 每个提供方下的模型。设置页每次打开拉一次，之后走缓存。
  route(`${API}/catalog`, async (_req, res) => {
    json(res, 200, await burner.catalog())
  })

  // 切模型：设置页「提供方 / 模型」按钮。
  route(`${API}/model`, async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '用 POST' })
      return
    }
    const body = await readBody(req)
    json(res, 200, await burner.setModel(body?.provider, body?.model))
  })

  // 换档：设置页那组按钮。默认 max = 16 路 × 64KB。
  route(`${API}/preset`, async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '用 POST' })
      return
    }
    const body = await readBody(req)
    json(res, 200, await burner.setPreset(body?.preset))
  })

  ctx.effect(() => () => {
    // 停用 / 卸载 / 关机：先熄火，再拆路由。abort 是同步生效的，之后不会再发请求。
    void burner.stop('plugin-disabled')
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 路由可能已经被宿主拆掉 */
      }
    }
  })

  if (cfg.autoStart) {
    void burner.start().then((result) => {
      if (result?.ok !== true) log(`[token-burner] 自动开烧失败：${String(result?.error ?? '未知原因')}`)
    })
  } else {
    log('[token-burner] 已挂载，autoStart=false，等面板点开始')
  }
}

export default { name, inject, apply }
