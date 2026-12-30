/**
 * 配置：默认值 + 运行时覆盖（环境变量优先于 patch 配置）。
 * 单例，只在 apply() 时写一次——门禁路径上每回合都要读，不能反复解析。
 */

const DEFAULTS = Object.freeze({
  gate: true,
  /**
   * 是否用 agent.steer() 把回合推回去要求评审。
   *
   * 默认值保持 true 以兼容既有测试与旧宿主；**发布配置（cordis.patch.yml）显式设为 false**。
   * 评审入口只有一条：主会话把改动交给「代码审查工程师」专家（summon_expert）。
   * 门禁不代跑任何命令，也不替模型发起评审。
   * steer=true 时门禁仍会把回合拉回一次、要求 agent 去调该工具；steer=false 时只记录状态
   * （needsAgentReview / reviewRoot / sessionCwd / hint）不推回，交给 agent 自己按提示决定。
   */
  steer: true,
  /**
   * 已废弃：门禁不再执行任何命令（评审由主会话召唤代码审查工程师发起）。
   * 保留该键仅为兼容旧配置，传入不产生任何效果。
   */
  autoReview: true,
  /**
   * 已废弃：门禁不再执行任何命令（评审由主会话召唤代码审查工程师发起）。
   * 保留该键仅为兼容旧配置，传入不产生任何效果。
   */
  autoReviewCwd: true,
  /**
   * 已废弃：门禁不再执行任何命令（评审由主会话召唤代码审查工程师发起）。
   * 保留该键仅为兼容旧配置，传入不产生任何效果。
   */
  autoReviewInput: '审查未提交的更改',
  /**
   * 已废弃：门禁不再执行任何命令（评审由主会话召唤代码审查工程师发起）。
   * 保留该键仅为兼容旧配置，传入不产生任何效果。
   */
  autoReviewTimeoutMs: 8000,
  gateMaxSteersPerTurn: 1,
  /**
   * 每会话最多推回几次。
   *
   * 原来是 3。但「改了代码就评审」生效后，3 次意味着一个正常长度的会话在第 3 回合
   * 之后就被静默放行，用户看到的表现又变成「不自动评审了」——预算太紧会把
   * 兜底规则架空。20 足够覆盖一个长会话，仍保留上限防止死循环。
   */
  gateMaxSteersPerSession: 20,
  /**
   * 兜底规则：只要改动里有非注释的代码变更就要评审（纯注释/纯文档放行）。
   * 关掉它就退回「只在命中七条规则时评审」的旧行为。
   */
  reviewAnyCodeChange: true,
  removalThreshold: 20,
  volumeThreshold: 120,
  /**
   * canary（变异检定）shadow 开关。
   *
   * 打开时门禁只在状态里记录「本会话有没有拿到一份能红一次的回执」，
   * **不参与放行**——这是刻意的第一步：先观察误伤与伪造情况，再谈武器化。
   * 本仓库两次教训（v0.8.1 pre-step 误伤、v0.9.0 stale 死路）都是新判据直接
   * 上线造成的，同一个坑不踩第三次。
   */
  canaryShadow: true,
  /**
   * 通用行为准则（Claude Code 风格）系统提示词分节开关。
   * 默认开启：以 role=system 段注入，权威层级高于 AGENTS.md 的 user 消息 guidance。
   */
  behaviorRules: true,
  /**
   * 跨项目稳定的 dsh 工具与验收约定（子代理/专家/ledger）系统提示词分节开关。
   */
  dshConventions: true,
  /**
   * 陪审团（M5）：固定三席（fact / opposition / gap）+ majority 判决。
   *
   * 默认全关：
   *  · enabled=false      → 不注册 jury_vote / jury_status，不读票箱，门禁行为与旧版完全一致
   *  · requireJury=false  → 即使收了票，decideReview 也不看它（既有判定逐字段不变）
   *
   * requireJury 只在 enabled=true 时生效：enabled=false 却要求陪审团，
   * 结果是永远「无票 → unavailable → 全部拦下」，那不是开关，是绊索。
   */
  jury: Object.freeze({ enabled: false, requireJury: false }),
  /**
   * 防打转提醒（spin guard）：
   * 同一调用失败 2 次、或连续 5 次工具调用无进展 → steer 提醒模型停下并 ask_user_question 问用户。
   * 只提醒不拦截；默认开启（可在 cordis.patch.yml 的 spinGuard 段关闭）。
   */
  spinGuard: Object.freeze({
    enabled: true,
    duplicateFailThreshold: 2,
    nonProgressThreshold: 5,
    /** 连续多少次 wait_agent 返回 timedOut:true（无新输入）就提醒停手。 */
    stalledPollThreshold: 2,
    maxSteersPerTurn: 2,
  }),
  ignoreGlobs: [],
  extraTriggerGlobs: [],
  /** turn-stopping 上的整体时间预算（毫秒）。超时一律 fail-open。 */
  timeoutMs: 5000,
  /** 关闭调试输出（DSH_REVIEW_GATE_DEBUG=1 打开）。 */
  debug: false,
});

let current = { ...DEFAULTS };
/** 「requireJury 被忽略」的告警只打一次（开关每回合都可能被重读，重复刷屏等于没有告警）。 */
let warnedRequireJuryIgnored = false;

function coerceInt(value, fallback, min = 0) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.trunc(n));
}

function coerceBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return fallback;
}

function coerceGlobs(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((g) => typeof g === 'string' && g.trim() !== '').map((g) => g.trim());
}

/**
 * 陪审团开关：对象形态 `{ enabled, requireJury }`。
 *
 * 非法输入（字符串/数组/null）一律按默认全关处理——这就是本插件的一贯口径：
 * 开关读不懂时选「不启用」，而不是选「启用但没票」。
 */
function coerceJury(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.freeze({
    enabled: coerceBool(process.env.DSH_REVIEW_GATE_JURY, coerceBool(raw.enabled, false)),
    requireJury: coerceBool(process.env.DSH_REVIEW_GATE_JURY_REQUIRE, coerceBool(raw.requireJury, false)),
  });
}

function coerceSpinGuard(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const d = DEFAULTS.spinGuard;
  return Object.freeze({
    enabled: coerceBool(process.env.DSH_REVIEW_GATE_SPIN_GUARD, coerceBool(raw.enabled, d.enabled)),
    duplicateFailThreshold: coerceInt(raw.duplicateFailThreshold, d.duplicateFailThreshold, 1),
    nonProgressThreshold: coerceInt(raw.nonProgressThreshold, d.nonProgressThreshold, 1),
    stalledPollThreshold: coerceInt(raw.stalledPollThreshold, d.stalledPollThreshold, 1),
    maxSteersPerTurn: coerceInt(raw.maxSteersPerTurn, d.maxSteersPerTurn, 1),
  });
}

/**
 * `requireJury=true` 但 `enabled` 没开：这条配置**不会拦任何回合**（jury 不读票、不注册工具）。
 * 静默无效是本插件最反对的失效形态——「用户以为在被拦，实际没拦」比没有这个开关更糟。
 * 用 console.warn 而不是 ctx.logger：applyConfig 在 apply() 之外也会被调用，拿不到 logger。
 */
function warnJuryMisconfig(jury) {
  if (jury.requireJury !== true || jury.enabled === true) return;
  if (warnedRequireJuryIgnored) return;
  warnedRequireJuryIgnored = true;
  console.warn(
    '[dsh-review-gate] jury.requireJury=true 但 jury.enabled 未开：requireJury 已被忽略，'
    + '不会拦任何回合；要真正启用请同时设 jury.enabled=true。',
  );
}

/** 由 apply() 调用一次，把 patch 配置与环境变量合并进来。 */
export function applyConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const jury = coerceJury(cfg.jury);
  warnJuryMisconfig(jury);
  current = {
    gate: coerceBool(process.env.DSH_REVIEW_GATE, coerceBool(cfg.gate, DEFAULTS.gate)),
    steer: coerceBool(process.env.DSH_REVIEW_GATE_STEER, coerceBool(cfg.steer, DEFAULTS.steer)),
    autoReview: coerceBool(process.env.DSH_REVIEW_GATE_AUTO, coerceBool(cfg.autoReview, DEFAULTS.autoReview)),
    autoReviewCwd: coerceBool(cfg.autoReviewCwd, DEFAULTS.autoReviewCwd),
    autoReviewInput: typeof cfg.autoReviewInput === 'string' && cfg.autoReviewInput.trim() !== ''
      ? cfg.autoReviewInput.trim()
      : DEFAULTS.autoReviewInput,
    autoReviewTimeoutMs: coerceInt(cfg.autoReviewTimeoutMs, DEFAULTS.autoReviewTimeoutMs, 500),
    gateMaxSteersPerTurn: coerceInt(cfg.gateMaxSteersPerTurn, DEFAULTS.gateMaxSteersPerTurn, 0),
    gateMaxSteersPerSession: coerceInt(cfg.gateMaxSteersPerSession, DEFAULTS.gateMaxSteersPerSession, 0),
    reviewAnyCodeChange: coerceBool(cfg.reviewAnyCodeChange, DEFAULTS.reviewAnyCodeChange),
    removalThreshold: coerceInt(cfg.removalThreshold, DEFAULTS.removalThreshold, 0),
    volumeThreshold: coerceInt(cfg.volumeThreshold, DEFAULTS.volumeThreshold, 0),
    canaryShadow: coerceBool(cfg.canaryShadow, DEFAULTS.canaryShadow),
    behaviorRules: coerceBool(process.env.DSH_REVIEW_GATE_BEHAVIOR_RULES, coerceBool(cfg.behaviorRules, DEFAULTS.behaviorRules)),
    dshConventions: coerceBool(process.env.DSH_REVIEW_GATE_DSH_CONVENTIONS, coerceBool(cfg.dshConventions, DEFAULTS.dshConventions)),
    jury,
    spinGuard: coerceSpinGuard(cfg.spinGuard),
    ignoreGlobs: coerceGlobs(cfg.ignoreGlobs),
    extraTriggerGlobs: coerceGlobs(cfg.extraTriggerGlobs),
    timeoutMs: coerceInt(cfg.timeoutMs, DEFAULTS.timeoutMs, 200),
    debug: coerceBool(process.env.DSH_REVIEW_GATE_DEBUG, DEFAULTS.debug),
  };
  return current;
}

export function getConfig() {
  return current;
}

export function resetConfigForTests() {
  current = { ...DEFAULTS };
  warnedRequireJuryIgnored = false;
  return current;
}
