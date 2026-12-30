/**
 * dsh-review-gate / spin-guard 纯逻辑层（防打转）：状态机 + 判定函数（无宿主依赖，可单测）。
 *
 * 目标（AGENTS.md §0「防打转」的宿主侧兜底）：
 *   - 同一调用（工具 + 参数）失败 duplicateFailThreshold 次（默认 2）→ steer 提醒停下问用户；
 *   - 连续 nonProgressThreshold 次（默认 5）工具调用没有进展（失败，或重复调用同一签名）→ steer 提醒；
 *   - 触发后清空计数，避免每步重复提醒；每回合最多 maxSteersPerTurn 次（默认 2）。
 *
 * 只读观测，不拦截/不改写任何工具调用；子会话与「用户交互 / 状态变更」工具不计数。
 * 观测点：
 *   - tools/post-execute：每个工具执行后拿到 exec / result / decision 判定成败与重复
 *   - agent/pre-step：下一步模型请求前通过 agent.steer() 注入提醒
 */

export const STEER_SOURCE_KIND = 'spin-guard'

/** 提问本身就是「已对齐用户」：清空打转计数，不算非进展调用。 */
const RESET_TOOLS = new Set(['ask_user_question'])

/** 默认不参与打转计数的工具（准备/记录类，重复是正常的）。 */
const DEFAULT_EXEMPT_TOOLS = [
  'skill',
  'mem_search',
  'mem_recall',
  'expert_brief',
  'ledger_open',
  'ledger_evidence',
  'ledger_check',
  'ledger_status',
  'ledger_close',
  'ledger_pin',
  'ledger_verify',
  'ledger_receipt',
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
]

function toPositiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

export function normalizeConfig(config = {}) {
  const extraExempt = Array.isArray(config.exemptTools) ? config.exemptTools : []
  return {
    enabled: config.enabled !== false,
    duplicateFailThreshold: toPositiveInt(config.duplicateFailThreshold, 2),
    nonProgressThreshold: toPositiveInt(config.nonProgressThreshold, 5),
    stalledPollThreshold: toPositiveInt(config.stalledPollThreshold, 2),
    maxSteersPerTurn: toPositiveInt(config.maxSteersPerTurn, 2),
    exemptTools: new Set([...DEFAULT_EXEMPT_TOOLS, ...extraExempt]),
  }
}

/** 与 dsh-review-gate / dsh-delegation-gate 同源：兼容 session.id → header.id → agent.id。 */
export function resolveSessionId(subject) {
  if (!subject || typeof subject !== 'object') return undefined
  const session = subject.session ?? (subject.agent && typeof subject.agent === 'object' ? subject.agent.session : undefined)
  if (session && typeof session === 'object') {
    if (typeof session.id === 'string' && session.id !== '') return session.id
    if (session.header && typeof session.header.id === 'string' && session.header.id !== '') return session.header.id
  }
  const agent = subject.agent && typeof subject.agent === 'object' ? subject.agent : subject
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id
  return undefined
}

/** 子会话（被委派出来的 agent）不套防打转钩子：它没法直接问用户，应回报给父会话。 */
export function isSubagent(agent) {
  if (!agent || typeof agent !== 'object') return false
  const session = agent.session
  const header = session?.header
  const depth = typeof header?.delegationDepth === 'number'
    ? header.delegationDepth
    : (typeof session?.delegationDepth === 'number' ? session.delegationDepth : 0)
  if (depth > 0) return true
  const origin = header?.origin ?? session?.origin
  return origin === 'subagent'
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') return JSON.stringify(value)
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    if (value === undefined) return 'null'
    return JSON.stringify(String(value))
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

/**
 * 调用签名：同一工具 + 同一参数才算重复。
 * bash 只取 command + workdir —— description / timeoutMs 变了仍是同一条命令。
 */
export function signatureOf(name, rawArgs) {
  const args = parseMaybeJson(rawArgs)
  let basis = args
  if (name === 'bash' && args && typeof args === 'object' && !Array.isArray(args)) {
    basis = { command: args.command ?? '', workdir: args.workdir ?? null }
  }
  // wait_agent 只有 timeout_ms 一个参数：换超时反复等是同一思路，算同一签名。
  if (name === 'wait_agent') basis = {}
  return `${name}|${stableStringify(basis)}`
}

function textOf(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((v) => textOf(v, depth + 1)).join('\n')
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (value.content !== undefined) return textOf(value.content, depth + 1)
    if (value.value !== undefined) return textOf(value.value, depth + 1)
  }
  return ''
}

export function resultText(decision, result) {
  const blocks = decision?.content
    ?? decision?.value?.content
    ?? result?.content
    ?? result?.value?.content
  return textOf(blocks)
}

/** 取最后一个 `[exit code: N]`；正文里打印的字面量不算，以结果尾部为准。 */
export function lastExitCode(text) {
  if (typeof text !== 'string') return undefined
  let last
  for (const m of text.matchAll(/\[exit code:\s*(-?\d+)\]/gi)) last = m[1]
  if (last === undefined) return undefined
  const n = Number(last)
  return Number.isFinite(n) ? n : undefined
}

/** 取结果开头的 HTTP 状态；只认 4xx/5xx（如 fetch_page 返回 `HTTP 422\n\n{...}`，isError 仍为 false）。 */
export function httpErrorStatus(text) {
  if (typeof text !== 'string') return undefined
  const head = text.trimStart().slice(0, 200)
  const m = /^HTTP(?:\/\d(?:\.\d)?)?\s+([45]\d\d)\b/i.exec(head)
  return m ? Number(m[1]) : undefined
}

export function isToolFailure(decision, result, text, name) {
  if (result && result.isError === true) return true
  if (decision && (decision.kind === 'block' || decision.kind === 'deny' || decision.kind === 'error')) return true
  if (name !== 'bash' && httpErrorStatus(text) !== undefined) return true
  const code = lastExitCode(text)
  return code !== undefined && code !== 0
}

/**
 * 「成功但没有进展」的轮询：wait_agent 返回 `{"timedOut":true}` 说明等满超时也没有新输入。
 * 工具层面 isError=false，但对任务推进是零进展；session-dee462f0 里模型连等 3 次空转 4 分钟。
 * 返回 'stalled'（timedOut:true）/ 'input'（timedOut:false）/ undefined（非轮询工具或不可解析）。
 */
export function waitAgentOutcome(name, text) {
  if (name !== 'wait_agent' || typeof text !== 'string') return undefined
  const parsed = parseMaybeJson(text.trim())
  if (parsed && typeof parsed === 'object' && typeof parsed.timedOut === 'boolean') {
    return parsed.timedOut ? 'stalled' : 'input'
  }
  if (/"timedOut"\s*:\s*true/.test(text)) return 'stalled'
  if (/"timedOut"\s*:\s*false/.test(text)) return 'input'
  return undefined
}

export function buildSpinSteerText(reason) {
  return [
    `[防打转 dsh-spin-guard] 检测到可能打转：${reason}。`,
    '按通用行为准则「防打转」：立刻停止重复尝试/重复命令/反复空等，先向用户汇报「已知 / 卡点 / 可选方案」，并用 `ask_user_question` 问 1–2 个最关键的问题（推荐选项放第一）请用户定夺。',
    '等待子代理/后台结果时不要换 timeout 反复 `wait_agent` 或全工作区 `glob`；最多一次有界等待，拿不到就汇报或问用户。',
    '不要换说法重试同一思路，不要假装有进展；若确认目标已达成或无需用户输入，直接收尾说明。',
  ].join('\n')
}

export function createSteerMessage(text, idFactory) {
  const id = typeof idFactory === 'function'
    ? idFactory()
    : (globalThis.crypto?.randomUUID?.() ?? `spin-guard-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: STEER_SOURCE_KIND },
  }
}

export function createSpinGuard(config = {}) {
  const cfg = normalizeConfig(config)
  const states = new Map()

  function freshState(turn) {
    return {
      turn,
      signatureCounts: new Map(),
      failedCounts: new Map(),
      streak: 0,
      stalledPolls: 0,
      pendingSteer: null,
      callsSinceSteer: 0,
      steers: 0,
      lastReason: null,
    }
  }

  function getState(sid, turn) {
    const prev = states.get(sid)
    const hasTurn = typeof turn === 'number'
    if (!prev) {
      const fresh = freshState(hasTurn ? turn : undefined)
      states.set(sid, fresh)
      return fresh
    }
    if (hasTurn && prev.turn !== undefined && prev.turn !== turn) {
      const fresh = freshState(turn)
      states.set(sid, fresh)
      return fresh
    }
    if (hasTurn && prev.turn === undefined) prev.turn = turn
    return prev
  }

  /** tools/post-execute：观察一次工具调用是否失败/重复，必要时排入一条 steer。 */
  function onPostToolUse(exec, result, decision) {
    if (!cfg.enabled) return undefined
    const name = exec?.name
    if (typeof name !== 'string' || name === '') return undefined
    const agent = exec?.agent
    if (isSubagent(agent)) return undefined
    const sid = resolveSessionId(agent) ?? 'anonymous'
    const st = getState(sid, undefined)

    if (RESET_TOOLS.has(name)) {
      st.signatureCounts.clear()
      st.failedCounts.clear()
      st.streak = 0
      st.stalledPolls = 0
      st.callsSinceSteer = 0
      return undefined
    }
    if (cfg.exemptTools.has(name)) return undefined

    const args = exec?.arguments ?? exec?.params ?? exec?.args ?? exec?.input
    const sig = signatureOf(name, args)
    const text = resultText(decision, result)
    const failed = isToolFailure(decision, result, text, name)
    const poll = failed ? undefined : waitAgentOutcome(name, text)

    const priorCount = st.signatureCounts.get(sig) ?? 0
    st.signatureCounts.set(sig, priorCount + 1)
    const priorFailed = st.failedCounts.get(sig) ?? 0
    let failedCount = priorFailed
    if (failed) {
      failedCount = priorFailed + 1
      st.failedCounts.set(sig, failedCount)
    } else {
      st.failedCounts.delete(sig)
      failedCount = 0
    }

    if (poll === 'stalled') {
      st.stalledPolls += 1
    } else if (poll === 'input') {
      st.stalledPolls = 0
    }

    const duplicate = priorCount >= 1
    const nonProgress = failed || duplicate || poll === 'stalled'
    if (nonProgress) {
      st.streak += 1
    } else {
      st.streak = 0
    }
    st.callsSinceSteer += 1

    if (st.pendingSteer || st.steers >= cfg.maxSteersPerTurn) return undefined

    let reason = null
    if (failed && failedCount >= cfg.duplicateFailThreshold) {
      reason = `同一调用（${name}）已失败 ${failedCount} 次`
    } else if (st.stalledPolls >= cfg.stalledPollThreshold) {
      reason = `wait_agent 已连续 ${st.stalledPolls} 次超时且没有新输入（换超时反复空等）`
    } else if (st.streak >= cfg.nonProgressThreshold) {
      reason = `连续 ${st.streak} 次工具调用没有进展（失败、重复调用或空等）`
    }
    if (!reason) return undefined

    st.pendingSteer = reason
    st.lastReason = reason
    // 给模型一次按提醒调整的机会：计数清零，再次打转需重新累计到阈值（且受 maxSteersPerTurn 限制）。
    st.signatureCounts.clear()
    st.failedCounts.clear()
    st.streak = 0
    st.stalledPolls = 0
    st.callsSinceSteer = 0
    return { steerQueued: true, reason }
  }

  /** agent/pre-step：把上一步排队的提醒通过 agent.steer 注入。 */
  function onPreStep(payload) {
    if (!cfg.enabled) return undefined
    const agent = payload?.agent
    if (!agent || typeof agent !== 'object') return undefined
    if (isSubagent(agent)) return undefined
    const sid = resolveSessionId(agent) ?? 'anonymous'
    const st = getState(sid, payload?.turn)
    if (!st.pendingSteer) return undefined
    const reason = st.pendingSteer
    st.pendingSteer = null
    st.steers += 1
    return { steer: buildSpinSteerText(reason), reason, steers: st.steers }
  }

  return { cfg, states, onPostToolUse, onPreStep }
}
