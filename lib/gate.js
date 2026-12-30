/**
 * 门禁层：挂在 agent/turn-stopping 上，未评审则把 agent 拉回一步。
 *
 * 三条必须照做的既有约束（都是别人用真实故障换来的）：
 *  1. steer 消息的 source.kind 必须是**裸生产方名**（这里是 'review-gate'），
 *     不能写 'plugin'。v4 的 assertV4RowAdmission 会直接拒收 kind:'plugin'，
 *     而且拒收发生在 encodeEvent 阶段——即 agent.steer() 已经返回之后——
 *     所以你自己的 try/catch 吞不掉它，表现为「会话报错但磁盘上没有任何解释」。
 *  2. turn-stopping 是被 await 的串行检查点，必须 return promise，
 *     fire-and-forget 会和回合关闭赛跑，steer 直接丢失。
 *  3. 整个函数 try/catch 兜底返回 undefined——门禁自己坏掉绝不能把回合卡死。
 */

import { checklistFor } from './brief.js';
import { getConfig } from './config.js';
import { collectDiff } from './evidence.js';
import { readJournal } from './journal.js';
import { capMap, LIMITS } from './bounded.js';
import { canaryStateOf } from './canary.js';
import { diag } from './diag.js';
import { scopeDiffToAuthored } from './authored.js';
import { observedPaths, observedSnapshot, repoRootFromObserved, repoRootsFromObserved, resolveSessionId } from './observed.js';
import { eventsOf, reviewCallInTurn } from './replay.js';
import { coverageFromReport } from './review-report.js';
import { gitRootOf } from './evidence.js';
import { resolveSessionCwd } from './session-cwd.js';
import { checkReviewTree, TREE_CHECK_TEXT } from './review-tree.js';
import { deltaScope } from './review-delta.js';
import { resolveReviewRoot, reviewKeyOf } from './review-scope.js';
import { classifyTurn } from './trivial-turn.js';
import { classifyTrigger, REASONS } from './trigger.js';
import { decideReview, REASON_TEXT } from './verdict.js';
import { aggregateJuryForGate, JURY_SEATS } from './jury.js';
import { clearJuryVotes, readJuryJournal } from './jury-store.js';
import { REVIEW_CALL_EXAMPLE, REVIEW_EXPERT_DISPLAY_NAME, REVIEW_TOOL_NAMES, isReviewExpertCall } from './review-expert.js';

export const STEER_SOURCE_KIND = 'review-gate';
/**
 * 唯一被接受的评审证据：主会话把改动交给「代码审查工程师」专家。
 *
 * 2026-11-16 契约变更：第三方 `@michengai/dsh-code-review` 已卸载，`dsh_code_review`
 * 工具与 `/review` 命令都不存在了。旧的「唯一证据工具」判据永远为假，门禁会一直催
 * 一个模型永远满足不了的要求。现在证据 = **工具名命中**（summon_expert / summon_experts）
 * 且 **expert 参数命中**「代码审查工程师」（见 lib/review-expert.js）。
 *
 * 子 Agent 的调用一律不算：它们根本进不了本函数（见 isSubagent 分支），
 * 而且子 Agent 的评审只当材料，不当作门禁证据。
 *
 * 2026-12-10 契约加严：证据还必须**指向当前这棵树**。会话中途切过目录（worktree /
 * working_directory）时，header.cwd 仍是创建时的旧目录，专家任务书若没写死 workdir，
 * 专家就按旧树取证——实测表现为「codereview 子 Agent 反复看错分支 → 同一交付物无限 review」。
 * 所以 stale=true 时额外要求那一次召唤的**参数文本**里出现实时目录或它的 toplevel；
 * 判据是纯函数（lib/review-tree.js），拿不到参数文本时降级为「只提示不拦」（不假装拦住）。
 */
const REVIEW_MATCH = isReviewExpertCall;
/** 结构性改动额外要求的证据来源。 */
const LENS_TOOL = 'lens';

/** 每个会话最近一次「通过评审」的 diff 摘要。 */
const reviewedDigest = new Map();
/** 每回合已催次数。 */
const turnSteers = new Map();
/** 每会话已催总额（必须有：payload.turn 缺失时只靠 turn 计数会被反复重置）。 */
const sessionSteers = new Map();
/** 最近一次判定的可观测状态，供 status 工具与变异测试读取。 */
const lastStatus = new Map();
/** 已写过 diag 的预算耗尽键：同一回合每个 pre-step 都判定一次，同一结论只留一条日志。 */
const budgetExhaustedLogged = new Set();
/**
 * 本会话改动涉及的仓库根（最近写入的排最前）。
 *
 * 单独记录而不是塞进 lastStatus，原因：lastStatus 有十几个分支各自覆盖写，
 * 逐处补字段既易漏又会互相覆盖；而「改了哪些项目」是会话级事实，
 * 与本次判定走哪个分支无关，应当独立于判定结果存在。
 */
const reposSeen = new Map();
/**
 * sessionId → 「本次评审该审哪棵树」：`{ cwd, source, header, root, stale, check }`。
 *
 * 与 reposSeen 同理放在顶层：lastStatus 有十几个分支各自覆盖写，逐处补字段既易漏
 * 又会互相覆盖；而「该审哪棵树」是会话级事实，与本次判定走了哪个分支无关。
 * `check` 是本回合的树校验结论（lib/review-tree.js 的返回值），供 status 排障。
 */
const sessionTree = new Map();
/** sessionId → 本次判定里被排除的「别的会话改的文件」。独立记录，不被 lastStatus 覆盖。 */
const authoredExcluded = new Map();
/**
 * 上一次**成功评审**时的 diff 文件快照（sessionId → { files }），R16 复审收窄的基线。
 *
 * 与 reviewedDigest 同时写，因为两者回答的问题不同：
 *   reviewedDigest —— 「这一版改动是不是已经审过了」（整份 digest 是否相同）
 *   reviewBasis    —— 「这版相比审过的那版，哪几个文件变了」（按文件签名比对）
 * 只存 {path,status,added,removed}：totals/reason 与复审范围无关，存进来只是浪费内存。
 */
const reviewBasis = new Map();
/**
 * sessionId → 本次复审应收窄到的范围（{ mode, files, reason }）。
 *
 * 与 reposSeen / authoredExcluded 同理放在顶层：lastStatus 有十几个分支各自覆盖写，
 * 复审范围是会话级事实，不该因为这次判定走了哪个分支而丢失。
 */
const reviewScope = new Map();
/**
 * sessionId → 最近一次**成功取证**得到的 diff 摘要 `{ digest, root, turn, at }`。
 *
 * 用途只有一个：让 jury_vote 把票绑在具体版本上。摘要由门禁自己算（与 reviewedDigest
 * 同一口径），所以「票箱里的 digest」与「本轮 diff.digest」是同一个字符串，
 * 比较才有意义；让工具自己再跑一遍 git 必然出现两套解析、两套结果。
 */
const lastDiff = new Map();

/** 需要评审时的默认提示。拒绝全量重审的提示由 scopeHint() 按基线生成。 */
const NEEDS_REVIEW_HINT = `需要评审：请在主会话调用 ${REVIEW_CALL_EXAMPLE} 让「${REVIEW_EXPERT_DISPLAY_NAME}」专家评审本次改动。门禁不代跑命令，也没有第二条入口。`;

/** 从 diff.files 拷一份只含评审范围所需字段的快照（不要存整个 diff）。 */
function diffSnapshot(files) {
  if (!Array.isArray(files)) return [];
  return files.map((file) => ({
    path: file?.path,
    status: file?.status,
    added: Array.isArray(file?.added) ? file.added.slice() : [],
    removed: Array.isArray(file?.removed) ? file.removed.slice() : [],
  }));
}

/** 复审提示最多点名几个文件（其余只报数量），避免 hint 长到没人读。 */
const SCOPE_LIST_LIMIT = 10;

/**
 * 把 deltaScope 的结果渲染成给 agent 的明确指令。
 *
 * 「只审这几个文件」必须写进 hint：hint 是 agent 唯一会读到的下一步动作，
 * 只把范围记进 status 里等于没要求——agent 看不到，下一次照样全量重审。
 */
function scopeHint(delta) {
  if (delta.mode !== 'narrow') return NEEDS_REVIEW_HINT;
  if (delta.files.length === 0) return '自上次评审以来没有新的改动，无需再次评审。';
  const listed = delta.files.slice(0, SCOPE_LIST_LIMIT);
  const rest = delta.files.length - listed.length;
  const more = rest > 0 ? `…另有 ${rest} 个` : '';
  return `复审只需覆盖自上次评审以来变更的 ${delta.files.length} 个文件：`
    + `${listed.join('、')}${more}。不要全量重审。`;
}

/** 当前是哪个检查点在判定：turn（回合收尾）或 pre-step（回合进行中）。 */
function budgetKeyOf(deps) {
  return typeof deps?.budgetKey === 'string' ? deps.budgetKey : 'turn';
}

function debug(...args) {
  if (getConfig().debug) console.log('[dsh-review-gate][debug]', ...args);
}

function sessionIdOf(agent) {
  const id = agent && typeof agent === 'object' ? agent.id : undefined;
  return typeof id === 'string' && id !== '' ? id : 'session';
}

/**
 * 会话目录：实时值优先，**绝不回退 process.cwd()**。
 *
 * 旧实现拿不到 cwd 时返回 process.cwd()——那是宿主进程自己的目录，所有会话共用，
 * 于是多会话并行时彼此评审对方的树。宁可放弃取证（返回 undefined），也不能审错。
 * 详见 lib/session-cwd.js 的注释。
 */
function cwdInfoOf(agent, deps, sid) {
  let live;
  try {
    live = typeof deps?.liveCwd === 'function' ? deps.liveCwd(agent) : undefined;
  } catch {
    live = undefined;
  }
  const info = resolveSessionCwd({ live, header: agent?.session?.header?.cwd });
  if (info.stale) diag(`cwd: 会话目录已切到 ${info.cwd}，但 header.cwd=${agent?.session?.header?.cwd}（header 只是初始值；把实时目录 ${info.cwd} 写进专家任务书，别让它按旧目录取证）`);
  return info;
}

/**
 * 会话创建时的目录（`session.header.cwd`）。
 *
 * 只用于**展示**「旧树是哪一棵」，绝不用于取证：cd 之后它不会更新（见 lib/session-cwd.js）。
 * 非字符串 / 空串一律 undefined（宁可少一行提示，也不要往里塞一个假路径）。
 */
function headerCwdOf(agent) {
  const value = agent?.session?.header?.cwd;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * 「本次评审该审哪棵树」的提示段。
 *
 * 为什么必须进 steer 文本（而不只是 status）：steer 是 agent 唯一会读到的下一步动作，
 * 只记进状态等于没要求——下一次它照样按 header.cwd 的旧树取证（2026-12-10 报障的形态）。
 *
 * @param {{ cwd?: string, root?: string, header?: string, stale?: boolean, check?: object }|null} tree
 */
export function renderTreeNote(tree) {
  if (!tree || typeof tree !== 'object') return '';
  const cwd = typeof tree.cwd === 'string' && tree.cwd !== '' ? tree.cwd : undefined;
  const root = typeof tree.root === 'string' && tree.root !== '' ? tree.root : undefined;
  if (cwd === undefined && root === undefined) return '';

  const where = [
    cwd !== undefined ? `实时目录 \`${cwd}\`` : '',
    root !== undefined ? `git 工作树根 \`${root}\`` : '',
  ].filter((x) => x !== '').join('，');
  const check = tree.check && typeof tree.check === 'object' ? tree.check : {};

  if (tree.stale !== true) {
    return `\n评审对象：${where}。任务书里写清 workdir，让专家按这棵树取证。`;
  }

  const header = typeof tree.header === 'string' && tree.header !== '' ? tree.header : undefined;
  const reviewRoot = typeof tree.reviewRoot === 'string' && tree.reviewRoot !== '' ? tree.reviewRoot : undefined;
  let note = `\n**评审对象（会话切过目录）**：${where}`
    + (header !== undefined ? `；header.cwd=\`${header}\` 只是创建时的旧值，不是这棵树` : '')
    + '。'
    + `\n任务书第一行必须写 workdir=${cwd ?? root}，并让专家先跑 `
    + '`git rev-parse --show-toplevel && git branch --show-current` 核对。';
  // 门禁取 diff 的树与 live cwd 不同时必须说出来：否则「按提示写 workdir」和
  // 「按实际改动所在的树写 workdir」看起来是两件矛盾的事，agent 只能猜。
  if (reviewRoot !== undefined && reviewRoot !== cwd && reviewRoot !== root) {
    note += `\n（本次改动实际取自 \`${reviewRoot}\`；改动在那棵树上时，参数里写它也接受。）`;
  }
  if (check.reason === 'mismatch') {
    note += '\n（本回合那次召唤的参数里没有出现上面的路径 → 已按 wrong-tree 判为不算评审证据。）';
  }
  if (check.degraded === true) {
    // 降级必须说出来：用户要能区分「校验通过」与「校验根本没跑」。
    note += `\n（本轮${TREE_CHECK_TEXT[check.reason] ?? '无法校验评审树'}：只提示，不拦，未假装拦住。）`;
  }
  return note;
}


/** 子 agent 是否也要单独拦（默认要）。 */
function isSubagent(agent) {
  const header = agent?.session?.header;
  const fromHeader = header && typeof header.delegationDepth === 'number' ? header.delegationDepth : undefined;
  const fromSession = agent?.session && typeof agent.session.delegationDepth === 'number'
    ? agent.session.delegationDepth
    : undefined;
  const depth = fromHeader ?? fromSession ?? 0;
  return depth > 0;
}

export function createSteerMessage(text) {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `review-gate-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: STEER_SOURCE_KIND },
  };
}

/**
 * 渲染推回提示。
 * @param {string[]} reasons
 * @param {{ files?: any[], partial?: boolean }} diff
 * @param {{ cwd?: string, root?: string, header?: string, stale?: boolean, check?: object }|null} [tree]
 *        「本次评审该审哪棵树」。省略时提示里不出现这一段（旧调用方行为不变）。
 */
export function renderGateText(reasons, diff, tree) {
  const where = reasons.length > 0 ? reasons.join('/') : '改动';
  const n = Array.isArray(diff.files) ? diff.files.length : 0;
  const partialNote = diff && diff.partial
    ? '\n（本次取证为降级模式：该目录不是 git 仓库，依据是本会话写过的文件路径，未比对 diff 内容）'
    : '';
  // 结构性改动（新增/删除代码文件）读单文件看不出来，必须从依赖图上看
  const lensNote = reasons.includes(REASONS.STRUCTURAL)
    ? `\n本次动了模块边界（新增/删除代码文件），请再用 ${LENS_TOOL} 看影响面：`
      + `impact / circular / metrics 至少各一次，不要只看单个文件。`
    : '';
  // 子 Agent 的评审不算证据，门禁也不管子 Agent（下面有独立的 isSubagent 早退）。
  // 主会话里若连召唤专家的工具都没有，要给一条诚实的退路，而不是让它装作已经评审完。
  const noToolNote = '\n如果工具面里没有 summon_expert（或 list_experts 的结果里没有 '
    + `「${REVIEW_EXPERT_DISPLAY_NAME}」），`
    + '请在结论里明确写「本会话无评审入口，未评审」，不要当作已完成。';
  // 只叫它「去评审」是不够的：子 agent 往往调完工具就收工，不做实质审查。
  // 把按改动类型生成的清单直接给出来，并要求逐条给结论 —— 这才是「审到位」。
  const items = checklistFor(reasons).slice(0, 4);
  const checklistNote = '\n审的时候逐条过（每条给「通过 / 有问题：具体是什么」）：\n'
    + items.map((t, i) => `  ${i + 1}) ${t}`).join('\n');
  return (
    `review: 本回合改动命中 ${where}（${n} 个文件），收工前需要一次独立评审。\n`
    + `请由主会话调用 ${REVIEW_CALL_EXAMPLE} 评审未提交的更改：`
    + '任务书里写清改动范围、验收命令与已知事实（要落盘产物就让它写 REVIEW.md）。\n'
    + '评审后不要再改代码——改了会重新触发。本条提示每回合最多 1 次。'
    // 树提示排在清单之前：「审哪棵树」错了，后面逐条审得再认真也是审另一个交付物。
    + renderTreeNote(tree)
    + lensNote
    + checklistNote
    + noToolNote
    + partialNote
  );
}

async function withTimeout(promise, ms, fallback) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 处理回合结束。永不抛错；返回被 steer 的文本（供测试断言）。
 * @param {{ agent?: any, turn?: number }} payload
 * @param {{ collectDiff?: Function, readJournal?: Function }} [deps] 测试注入
 */
export async function handleTurnStopping(payload, deps = {}) {
  // sid 必须在 try **之外**定下来：兜底 catch 出口也要按 I1 清 reviewScope、并写出
  // 「门禁坏了」的状态。原先它声明在 try 里，抛错时 catch 拿不到它，只能空手返回——
  // 于是抛错这一轮会继续把上一轮的 reviewScope 当成本轮事实（I1 漏的最后一条路）。
  let sid;
  try {
    sid = sessionIdOf(payload?.agent);
  } catch {
    sid = 'session';
  }
  try {
    const cfg = getConfig();
    if (!cfg.gate) return undefined;

    const agent = payload?.agent;
    if (!agent || typeof agent.steer !== 'function') return undefined;
    // 子 Agent 一律不参与门禁：门禁只认**主会话**的专家评审调用作为证据（子 Agent 的评审
    // 只当材料）。给子 Agent 也判一次，等于让它为一个不计入证据的调用反复被推回。
    // 这是**契约**，不是开关：旧配置项 gateSubagents 已删除，避免「配置说开、实际不开」。
    if (isSubagent(agent)) return undefined;

    // 会话目录必须在一切取证之前定下来：拿不到就放弃（宁可这一回合不判，也不能用
    // 进程 cwd 去审别人的树）。
    const cwdInfo = cwdInfoOf(agent, deps, sid);
    if (cwdInfo.cwd === undefined) {
      // I1：这一轮没有算出任何窄范围 → 上一轮留下的那个必须作废，
      // 否则外部会把「上一轮的复审范围」当成本轮事实（把复审引到已不在 diff 里的文件）。
      reviewScope.delete(sid);
      // 「该审哪棵树」这一轮也算不出来 —— 不能留着上一轮的，否则外部读到的是一棵
      // 早已不是当前会话的树（与 reviewScope 的 I1 同一个道理）。
      sessionTree.delete(sid);
      lastStatus.set(sid, { skipped: 'no-cwd', reason: '会话没有可用目录（无实时值也无 header.cwd），不做取证' });
      diag(`turn-stopping: 会话 ${sid} 无可用目录，放行`);
      return undefined;
    }
    // 树的**基本事实**先落状态（cwd/source/header/stale），toplevel 稍后补：
    // 后面十几个分支各自 return，逐处补字段必漏（同理 reviewScope 的教训）。
    sessionTree.set(sid, {
      cwd: cwdInfo.cwd,
      source: cwdInfo.source,
      header: headerCwdOf(agent),
      root: undefined,
      stale: cwdInfo.stale === true,
    });
    // 观察记录用的 key 必须与记录侧一致（session.id 优先），否则降级取证对不上
    const obsSid = resolveSessionId(agent) ?? sid;
    const collect = deps.collectDiff ?? collectDiff;
    const readJ = deps.readJournal ?? readJournal;

    // ① 事件源
    const ev = eventsOf(agent.session);
    if (!ev.available) {
      // fail-open，但必须留下「为什么跳过」——否则「按设计放行」和「插件坏了」
      // 在外部看起来完全一样，这正是最难查的一类故障。
      reviewScope.delete(sid); // I1：同上，这一轮没有窄范围
      lastStatus.set(sid, { skipped: 'no-events', detail: ev.source });
      debug('turn-stopping: 事件源不可得，放行', ev.source);
      return undefined;
    }

    // ①.5 评审范围：以「本会话写过的文件」为准
    //
    // 实测：会话 header.cwd 是主仓库，21 次 edit 全落在 <主仓库>/.worktrees/<feat>/。
    // 第三方 /review 读 header.cwd（projection 的初始值，cd 后不再更新）→ 它审主区域，
    // 改动一行都看不到。所以范围必须由写入路径反推，而不是信任会话目录。
    // 「这个会话在改哪些项目」——工作区根常常是多个独立仓库的父目录，一个会话
    // 可以同时改两个仓库。只取一个根 = 静默漏审另一个，而用户无从察觉。
    // 所以这里拿全量列表（最近写入的排最前），主范围用列表头，其余仅记录。
    let observedRoots;
    try {
      observedRoots = typeof deps.repoRoots === 'function'
        ? await deps.repoRoots(obsSid)
        : typeof deps.repoRoot === 'function'
          ? [await deps.repoRoot(obsSid)].filter(root => typeof root === 'string' && root !== '')
          : await repoRootsFromObserved(obsSid);
    } catch {
      observedRoots = [];
    }
    if (!Array.isArray(observedRoots)) observedRoots = [];
    const observedRoot = observedRoots[0];
    if (observedRoots.length > 0) reposSeen.set(sid, observedRoots);
    if (observedRoots.length > 1) {
      diag(`repos: 本会话改动跨 ${observedRoots.length} 个仓库（主范围 ${observedRoots[0]}）：${observedRoots.join(', ')}。本次只审主范围，其余仓库未覆盖。`);
    }
    // 会话目录所在的 git 根：必须与写入根**比 git 根**，不能比路径包含
    // （`<repo>/.worktrees/feat` 在 `<repo>` 之下，但 toplevel 是它自己，且被主仓库 .gitignore 忽略）。
    let sessionRoot;
    try {
      sessionRoot = typeof deps.gitRoot === 'function' ? await deps.gitRoot(cwdInfo.cwd) : await gitRootOf(cwdInfo.cwd);
    } catch {
      sessionRoot = undefined;
    }
    const scope = resolveReviewRoot({ sessionCwd: cwdInfo.cwd, sessionRoot, observedRoot });
    // 补上 toplevel。root 只在真的是字符串时收下：注入的 gitRoot / 旧 runner 可能给出对象，
    // 把它 String 成 "[object Object]" 会变成一个**看起来像路径**的假树（实测过）。
    sessionTree.set(sid, {
      ...(sessionTree.get(sid) ?? { cwd: cwdInfo.cwd, source: cwdInfo.source, header: headerCwdOf(agent), stale: cwdInfo.stale === true }),
      root: typeof sessionRoot === 'string' && sessionRoot.trim() !== '' ? sessionRoot.trim() : undefined,
      // 门禁实际取 diff 的那棵树（`reviewRoot`）：专家按它取证才是对的，
      // 所以树校验**必须**也接受它，否则判据比门禁自己的提示更严（误拦）。
      reviewRoot: typeof scope.root === 'string' && scope.root !== '' ? scope.root : undefined,
    });
    capMap(sessionTree, LIMITS.sessions);
    if (cwdInfo.stale === true) {
      diag(`tree: 会话切过目录，本次评审必须指向 ${cwdInfo.cwd}（header 旧值 ${headerCwdOf(agent) ?? '?'}）；召唤参数里出现该路径才算证据`);
    }
    if (scope.source === 'observed' && scope.root !== cwdInfo.cwd) {
      diag(`scope: 评审范围改用写入根 ${scope.root}（会话根 ${sessionRoot ?? cwdInfo.cwd}，判据 ${scope.basis}）${scope.mismatch ? ' [mismatch]' : ''}`);
    }

    // ② 当前改动：优先 git diff；取不到时降级用「本会话观察到的写文件」
    //
    // diffRoot 记住**这份 diff 实际是从哪棵树取的**（scope.root 未必是最终那棵：
    // 回落重试会换成反推的仓库根，降级取证则只有会话目录可用）。reviewedDigest /
    // reviewBasis 必须按它分区，否则「A 仓审过的摘要」会放行 B 仓同样内容的改动。
    let diffRoot = scope.root;
    let diff = await withTimeout(collect(scope.root), cfg.timeoutMs, { available: false, reason: 'timeout' });
    // 回落①：会话 cwd 未必是 git 仓库。
    //
    // 实测：工作区根 /Users/zhe.chen/Desktop/dsh/github 是多个插件仓库的父目录，
    // 它自己不是仓库（`git rev-parse` 直接报 not a git repository），改动全在子目录
    // 的仓库里。这种情况下 `git diff` 必然失败，门禁只能退到「本会话写过的文件」——
    // 而那条路只看 edit/write、看不见 bash 改的文件，且插件重载就清零。
    // 结果就是「改完代码不自动评审」，而且外部完全看不出原因。
    //
    // 这条路径早先漏了回落（只有 review_brief 做过）。这里补上，
    // 顺序是：cwd → 反推的仓库根 → 观察记录。
    if (!diff || diff.available !== true) {
      let root;
      try {
        root = typeof deps.repoRoot === 'function'
          ? await deps.repoRoot(obsSid)
          : await repoRootFromObserved(obsSid);
      } catch {
        root = undefined;
      }
      if (typeof root === 'string' && root !== '' && root !== cwdInfo.cwd) {
        const retry = await withTimeout(collect(root), cfg.timeoutMs, { available: false, reason: 'timeout' });
        if (retry && retry.available === true) {
          debug('turn-stopping: cwd 无 diff，改用仓库根取证', root);
          diff = retry;
          diffRoot = root;
        }
      }
    }

    if (!diff || diff.available !== true) {
      // 降级取证的路径要按 cwd 相对化，否则跨模块规则会被「共同根目录」抵消
      const obsDeps = { cwd: cwdInfo.cwd };
      if (typeof deps.readFile === 'function') obsDeps.readFile = deps.readFile;
      const fallback = await observedSnapshot(obsSid, obsDeps);
      if (fallback && fallback.available) {
        debug('turn-stopping: git 不可用，降级为会话观察取证', diff?.reason, fallback.files.length);
        diff = fallback;
        // 降级取证的路径按 cwd 相对化 → 这份 diff 属于「会话目录」这棵树
        diffRoot = cwdInfo.cwd;
      } else {
        // I1：这一轮取不到 diff，没有窄范围可算 → 清掉上一轮的。
        // 但**不动 reviewBasis**：取证失败只是这一轮看不见，基线本身仍然有效，
        // 下一轮取证恢复时要继续用它算同样的窄范围（弃用会让复审退化成全量）。
        reviewScope.delete(sid);
        lastStatus.set(sid, {
          skipped: 'no-diff',
          detail: diff?.reason ?? 'unknown',
          cwd: cwdInfo.cwd,
          cwdSource: cwdInfo.source,
          observedWrites: observedPaths(obsSid).length,
        });
        debug('turn-stopping: diff 不可得且无观察记录，放行', diff?.reason);
        return undefined;
      }
    }

    // 记下这一版 diff 的摘要：jury_vote 用它把票绑到具体版本（lib/jury-store.js）。
    // 必须在 diff 确认可用之后——取不到 diff 的一轮没有「版本」可言，不能当绑定依据。
    // 摘要由门禁自己算，与 reviewedDigest 同一口径。
    try {
      if (typeof diff.digest === 'string' && diff.digest !== '') {
        const previous = lastDiff.get(sid);
        const sameDigest = Boolean(previous) && previous.digest === diff.digest;
        const turnNow = typeof payload?.turn === 'number' ? payload.turn : previous?.turn;
        lastDiff.set(sid, {
          digest: diff.digest,
          root: diffRoot,
          // minTurn 的语义是「这版 diff 从哪一回合开始存在」，不是「门禁最后一次看它的回合」。
          // 同一 digest 的后续取证沿用**首次**回合；否则同一版 diff 第二轮取证会把上一轮
          // 投出的票误杀（评审报告已覆盖当前 diff 的既有路径下，本回合可能没有新调用）。
          turn: sameDigest ? previous.turn : turnNow,
          // at 同理：只在 digest 变化时推进，保证「调用时刻 ≥ 这版 diff 首次被观察时刻」可比。
          at: sameDigest ? previous.at : Date.now(),
          lastSeenTurn: turnNow,
        });
        capMap(lastDiff, LIMITS.sessions);
      }
    } catch {
      // 记录摘要失败不能影响门禁
    }

    // 取证成功、但确认「没有改动」（git 干净或降级取证没看到写入）。
    // 必须单独记一条状态：否则它会一路落到 ③ 的「未命中触发规则」，status 里只剩
    // reviewed:false，外部就无法分辨「真的没改」和「取证坏了 / 门禁根本没跑」——
    // 这正是最难查的一类静默故障。放行行为不变（不能让纯讨论回合被卡死）。
    if (Array.isArray(diff.files) && diff.files.length === 0) {
      lastStatus.set(sid, {
        skipped: 'no-diff-evidence',
        reviewed: false,
        noChange: true,
        source: diff.partial === true ? 'observed' : 'git',
        cwd: cwdInfo.cwd,
        cwdSource: cwdInfo.source,
      });
      debug('turn-stopping: 取证成功且确认无改动，放行');
      // R16：确认无改动 = 这一轮不需要评审，上一轮留下的窄范围同样已被消费。
      // 留着它会让 statusOf() 在本轮明确「没改动」的情况下仍报告一个复审范围。
      reviewScope.delete(sid);
      return undefined;
    }

    // ③ 只评审**本会话自己改的**改动。
    //
    // 同一分支常被多个会话同时改，而 `git diff` 看到的是整棵树。不收敛的话，
    // 本会话的评审会把别的会话的改动一起评进去——评了不该评的，报告也会把
    // 别人的功过算到这次任务头上（用户明确要求：只评审自己的改动）。
    //
    // 归属只能按「本会话实际写过哪些文件」判断，所以这里刻意保守：
    // 观察为空 / 观察不属于本仓库 → 不收敛（宁可照原样评，也不要静默收成空集）。
    let authoredScope = { applied: false, authored: [], excluded: [], reason: 'not-applicable' };
    try {
      // 降级取证（partial=true）的 files 本来就来自「本会话写过的文件」，
      // 天然全是自己的，再做归属收敛只会把路径语义搞混（快照里的 path 是相对 cwd、
      // 不是相对仓库根）→ 会把本该评审的改动整批排除掉。
      authoredScope = diff?.partial === true
        ? { applied: false, authored: [], excluded: [], reason: 'partial-snapshot' }
        : scopeDiffToAuthored(diff, observedPaths(obsSid), scope.root);
    } catch {
      authoredScope = { applied: false, authored: [], excluded: [], reason: 'error' };
    }
    if (authoredScope.applied) {
      // 记在独立 map：lastStatus 有十几个分支各自覆盖写，塞进去会被冲掉。
      if (authoredScope.excluded.length > 0) authoredExcluded.set(sid, authoredScope.excluded);
      if (authoredScope.diff.files.length === 0) {
        // 本次 diff 全是别的会话改的：没有本会话的东西可审。
        // 注意这与「确认无改动」是不同结论，必须能区分（noChange=false）。
        // I1：这一轮没有本会话的改动 → 没有窄范围可算，上一轮留下的必须作废。
        reviewScope.delete(sid);
        lastStatus.set(sid, {
          skipped: 'other-session-only',
          reviewed: false,
          noChange: false,
          cwd: cwdInfo.cwd,
          cwdSource: cwdInfo.source,
          excludedFiles: authoredScope.excluded,
          authoredWrites: authoredScope.authored.length,
        });
        debug('turn-stopping: 改动全部不属于本会话，跳过评审', authoredScope.excluded.length);
        return undefined;
      }
      if (authoredScope.excluded.length > 0) {
        diag(`authored: 只评审本会话改的 ${authoredScope.diff.files.length} 个文件，排除其它会话的 ${authoredScope.excluded.length} 个：${authoredScope.excluded.slice(0, 8).join(', ')}`);
      }
      diff = authoredScope.diff;
    }

    // ② 该不该触发——必须在判决之前算出来：结构性改动要求额外证据（lens）
    const cls = classifyTrigger(diff, {
      ignoreGlobs: cfg.ignoreGlobs,
      extraTriggerGlobs: cfg.extraTriggerGlobs,
      thresholds: { removal: cfg.removalThreshold, volume: cfg.volumeThreshold },
      reviewAnyCodeChange: cfg.reviewAnyCodeChange,
    });
    const requiresLens = cls.reasons.includes(REASONS.STRUCTURAL);

    // ④ 这版 diff 是否已经评审过
    //
    // 键必须带 root：digest 里不含仓库根，跨仓内容相同时会被判「已评审」而一个字都没审
    // （false pass）。同会话换仓 = 另一份工作，必须重新评审。
    const reviewKey = reviewKeyOf(sid, diffRoot);
    const rec = reviewedDigest.get(reviewKey);
    if (rec && rec.digest === diff.digest) {
      // I1：已评审这一轮同样没有窄范围 → 清掉上一轮的。
      reviewScope.delete(sid);
      // 外部（review_gate_status / 注入提示）只能读 lastStatus，这里不写的话它会继续显示
      // 上一轮的 needsAgentReview=true，把「已评审」误报成「待评审」。
      lastStatus.set(sid, {
        skipped: 'already-reviewed',
        reviewed: true,
        digest: String(diff.digest ?? '').slice(0, 12),
      });
      debug('turn-stopping: 这版 diff 已评审', diff.digest.slice(0, 12));
      return undefined;
    }

    // ⑤ 本回合是否把改动交给代码审查工程师评审，且那次调用成功
    //
    // 判据有两半，缺一半就会漏放：**工具名**（summon_expert / summon_experts）
    // 与 **expert 参数**（代码审查工程师的三种写法）。只看工具名会把「叫 UI 设计师」
    // 当成评审（门禁整体失效）；只看专家参数会把一次失败的调用当成证据。
    // 细节见 lib/review-expert.js 的注释与 tests/review-expert.test.js 的边界输入。
    const call = reviewCallInTurn(ev.events, {
      toolNames: REVIEW_TOOL_NAMES,
      match: REVIEW_MATCH,
      turn: payload?.turn,
    });
    // ⑤.5 这次评审能不能证明「审的是当前这棵树」。
    // 只在会话切过目录（stale）时启用；判据是纯函数 lib/review-tree.js，返回值三态：
    //   ok=false            参数文本里确实没有实时目录/它的 toplevel → 判 wrong-tree（拦）
    //   degraded=true       拿不到参数文本 → **降级为只提示不拦**（注释里写明原因，不假装拦住）
    //   required=false      没切过目录 → 行为完全不变
    const treeFacts = sessionTree.get(sid) ?? {
      cwd: cwdInfo.cwd,
      source: cwdInfo.source,
      header: headerCwdOf(agent),
      root: undefined,
      stale: cwdInfo.stale === true,
    };
    const treeCheck = checkReviewTree({
      stale: treeFacts.stale,
      cwd: treeFacts.cwd,
      root: treeFacts.root,
      reviewRoot: treeFacts.reviewRoot,
      call,
    });
    sessionTree.set(sid, { ...treeFacts, check: treeCheck });
    if (treeCheck.reason === 'mismatch') {
      diag(`tree: 本回合召唤参数里没有出现 ${treeFacts.cwd ?? treeFacts.root} → 不算评审证据（wrong-tree）`);
    } else if (treeCheck.degraded === true && treeCheck.required === true) {
      diag(`tree: ${TREE_CHECK_TEXT[treeCheck.reason] ?? treeCheck.reason}（只提示，不拦）`);
    }
    // 本会话里有没有**成功跑通过**一次专家评审：这个信号只用于诊断（进 status），
    // 不参与分流判定——但仍按「成功过」而不是「出现过」计算：一次失败的调用同样会留下
    // tool/call，拿它当证据等于谎报「本会话具备评审能力」。
    const reviewToolAvailable = call.seen === true;
    // 明确失败过就记下来：它决定判决层的 reason 是 call-failed 还是 no-call。
    // 之前这里只取 seen/unresolved，失败的调用被静默丢掉 → 失败被报成「没调用」。
    const anyCallFailed = call.failed === true;
    const callTool = call.seen || call.unresolved || call.failed ? call.tool : undefined;
    const lensCall = reviewCallInTurn(ev.events, { toolName: LENS_TOOL, turn: payload?.turn });
    const journal = await withTimeout(readJ(agent.id), 200, { verdict: 'unknown' });

    // 关键：若已有一条更早的评审记录，而当前 diff 与它不同，则「历史上那次调用」
    // 不能算数——必须有一次**晚于该记录**的调用，否则就是「评审完又改」。
    // turn 缺失导致无法证明先后时，保守判为未覆盖（宁可多催一次，不可放过）。
    let callCounts = call.seen;
    if (rec && rec.digest !== diff.digest) {
      const turnNow = typeof payload?.turn === 'number' ? payload.turn : undefined;
      const turnPrev = typeof rec.turn === 'number' ? rec.turn : undefined;
      const turnProvesLater = turnNow !== undefined && turnPrev !== undefined && turnNow > turnPrev;
      // turn 拿不到时（宿主可以不传）改由 callId 身份证明先后：记下当初评审用的 callId，
      // 而现在这次成功调用的 callId 与它不同 ⇒ 必然是一次新的调用。
      // 只认 turn 会让这类会话永远判 stale——重审多少次都放不出去（本轮修复引入过的死路）。
      const idProvesLater = typeof rec.callId === 'string'
        && typeof call.callId === 'string'
        && rec.callId !== call.callId;
      callCounts = call.seen && (turnProvesLater || idProvesLater);
    }

    // 【已不适用，仅保留兼容】1.0.9+ 的第三方插件曾把评审报告作为用户消息注入会话
    // （source.kind=michengai-code-review）。那个插件 2026-11-16 已从 profile 卸载，
    // 本机不会再产生这类事件；这条分支留着只为「以后装回插件」不至于把已评审误判成未评审。
    // **它不再是被推荐的入口**，也不在系统提示里出现（提示只写专家评审一条路）。
    // 这条消息由宿主写入、模型无法凭空制造，因此仍按证据处理。
    const report = coverageFromReport(ev.events);
    if (report.reviewed === true) debug('turn-stopping: 找到覆盖当前 diff 的评审报告');

    // 运维回合判定提前到这里：下面「已评审」分支要用它决定要不要消费陪审团票。
    // （消费必须在「确实用 jury 放行」之后；运维回合不该吃掉刚投的票。）
    const turnKind = classifyTurn(ev.events, { turn: payload?.turn });

    // ---- 陪审团（M5，默认关闭）--------------------------------------------
    // 三席（fact / opposition / gap）的票由主会话用 jury_vote 登记，票箱在
    // lib/jury-store.js。这里：
    //  · enabled=false → 不读票、不聚合、不进判决（默认路径零成本、行为不变）
    //  · enabled=true + requireJury=false → 只把票型写进状态供观察，不改放行
    //  · enabled=true + requireJury=true  → 聚合成「额外输入」并入 decideReview
    //
    // 票型成立要求三席齐备（aggregateJuryForGate）：两票 pass 可能只是第三票还没投，
    // 把「还没投完」当通过正是这套门禁要防的谎报。
    const juryCfg = cfg.jury && typeof cfg.jury === 'object' ? cfg.jury : {};
    const juryOn = juryCfg.enabled === true;
    const juryRequired = juryOn && juryCfg.requireJury === true;
    let juryVotes = [];
    let juryAggregate = null;
    let juryInvalidReason = '';
    if (juryOn) {
      const journal = readJuryJournal(sid);
      juryVotes = journal.votes;
      if (journal.invalid === true) {
        // 票箱里有一张非法票 = 整份票型不可用（P1-1）。不能拿剩下的票算多数，
        // 否则 [pass,pass,坏票,pass] 会把本该 unavailable 的形状读成 pass。
        juryInvalidReason = journal.reason;
        juryAggregate = {
          verdict: 'unavailable',
          need: JURY_SEATS,
          counts: { pass: 0, fail: 0, insufficient: 0, undecidable: 0, total: juryVotes.length },
          reason: journal.reason,
        };
      } else {
        // 票必须绑在当前这版 diff 上：digest 不一致的票一律让票型不成立。
        juryAggregate = aggregateJuryForGate(juryVotes, { digest: diff.digest });
      }
    }

    const decision = decideReview({
      eventsAvailable: true,
      callSeen: callCounts || report.reviewed === true,
      // 不能再固定写 true：那会让 verdict 的 call-failed 分支永远不可达，
      // 「调了但失败」被汇报成「没调」，排查方向完全错。
      resultOk: callCounts ? true : (anyCallFailed ? false : null),
      journalVerdict: journal.verdict,
      // 有更早的评审记录且当前 diff 与它不同：只有一次更晚的调用才算覆盖这版改动。
      // 之前固定传 undefined，导致 verdict 的 stale 分支同样不可达，
      // 「审完又改」被报成 no-call。没有历史记录时才是「无法判定」（undefined）。
      digestFresh: rec && rec.digest !== diff.digest ? callCounts === true : undefined,
      requiresLens,
      lensSeen: lensCall.seen,
      reviewTool: callTool ?? null,
      reviewToolAvailable,
      callUnresolved: callCounts ? false : call.unresolved === true,
      // 三态：拿不到参数文本 / 没切过目录时一律 undefined = 不参与判定（降级为只提示）。
      // 只有「确实拿到了参数文本、且里面不含实时目录」才是 false。
      treeOk: treeCheck.enforced === true ? treeCheck.ok : undefined,
      // jury 只在开关打开时传入；requireJury=false 时判决层根本不看它。
      jury: juryOn ? juryAggregate : undefined,
      juryRequired,
    });

    // canary（shadow）：本会话有没有拿到一份「能红一次」的回执。
    // 只写状态，绝不进 reasons / 绝不改 reviewed —— 这一版不参与放行。
    // 会话级而非回合级：回执还没与 diff 摘要绑定（下一版的事），
    // 所以「上回合拿到过」证明不了「覆盖了这版改动」，只能用来观察。
    const canaryState = cfg.canaryShadow ? canaryStateOf(sid) : 'off';
    if (cfg.canaryShadow) debug('canary(shadow)', { state: canaryState });

    // 已评审：记下摘要与回合，之后同一版 diff 不再拦
    if (decision.reviewed) {
      reviewedDigest.set(reviewKey, { digest: diff.digest, turn: payload?.turn, callId: call.callId });
      capMap(reviewedDigest, LIMITS.sessions);
      // R16：同时记下这版 diff 的文件快照。下一次「评审后又改」时，
      // deltaScope 拿它当基线算出「只有哪几个文件变了」，不必全量重审。
      // 值里同时记 root：读侧（statusOf / 排障）要能看出这份基线属于哪棵树
      reviewBasis.set(reviewKey, { root: diffRoot, files: diffSnapshot(diff.files) });
      capMap(reviewBasis, LIMITS.sessions);
      // R16：reviewScope 是「待用的复审指令」，这一轮评审已经完成 → 它被消费掉了。
      // 不清掉的话，statusOf() 会把上一轮的窄范围当成当前事实继续报告，
      // 读到的是一个陈旧字段（下一轮反正会重算，所以正确性靠这里而不是靠重算）。
      reviewScope.delete(sid);
      // 陪审团票在**确实被用来放行**之后才消费（P2）：运维回合（只 commit/push）
      // 与「没命中触发规则」的回合不该吃掉刚投的票。denied 的回合也不消费——
      // 票已绑 digest，代码改了自然对不上，没改就还是同一版，重投是白费。
      if (juryRequired && juryVotes.length >= JURY_SEATS && cls.trigger === true && turnKind.trivial !== true) {
        try {
          clearJuryVotes(sid);
        } catch {
          // 清理失败不影响本次判决（判决已经算完）。
        }
      }
      // reviewTool 要一起写：批量（summon_experts）与单发（summon_expert）都算，
      // 排障时得能看出「是哪一种召唤被接受了」，否则只能靠翻会话日志猜。
      lastStatus.set(sid, {
        reviewed: true,
        reason: decision.reason,
        reasons: [],
        digest: diff.digest,
        reviewTool: callTool ?? null,
        canary: canaryState,
        // 「这次评审审的是哪棵树」与判定结果写在一起：外部只读 last 时也能核对
        tree: { ...treeFacts, check: treeCheck },
        ...(juryOn ? { jury: juryStatusOf(juryVotes, juryAggregate, juryRequired, diff.digest, juryInvalidReason) } : {}),
      });
      debug('turn-stopping: 已评审', decision.reason);
      return undefined;
    }

    // ⑤.5 运维回合（只提交/推送/打 tag，没有写文件）不评审：
    // `git commit` 会把之前改好的文件带进 diff 触发规则，但这一回合并没有改代码。
    if (turnKind.trivial === true) {
      reviewScope.delete(sid); // I1：运维回合免评审 → 没有窄范围
      lastStatus.set(sid, {
        skipped: 'ops-only',
        reason: '本回合只有运维操作（提交/推送等），没有写文件',
        cwd: cwdInfo.cwd,
        reviewRoot: scope.root,
      });
      debug('turn-stopping: 运维回合，免评审', turnKind.reason);
      return undefined;
    }

    // ⑥ 该不该触发（cls 已在 ③ 算好）
    lastStatus.set(sid, {
      reviewed: false,
      reason: decision.reason,
      reasons: cls.reasons,
      requiresLens,
      lensSeen: lensCall.seen,
      reviewTool: callTool ?? null,
      undetermined: cls.undetermined,
      files: diff.files?.length ?? 0,
      canary: canaryState,
      turnSteers: turnSteers.get(`${sid}::${payload?.turn ?? 'noTurn'}`) ?? 0,
      sessionSteers: sessionSteers.get(sid) ?? 0,
      ...(juryOn ? { jury: juryStatusOf(juryVotes, juryAggregate, juryRequired, diff.digest, juryInvalidReason) } : {}),
    });
    if (!cls.trigger) {
      debug('turn-stopping: 未命中触发规则，放行');
      // R16：一条触发规则都没命中 = 这一轮不需要评审，上一轮留下的窄范围同样已被消费。
      // 不清掉的话，门禁已经放行（reasons=[]、没有 needsAgentReview），
      // statusOf() 却还在报告上一轮的复审范围——而注入提示与 README 都要求 agent
      // 「按 reviewScope 做窄范围复审」，那会把复审引到一个已不在 diff 里的文件，
      // 真正变了的文件反而被漏掉。
      reviewScope.delete(sid);
      return undefined;
    }

    // R16：确认「需要评审」之后才算复审范围。有上一次成功评审的快照就以它为基线收窄，
    // 提示里点名要复审的文件；没有基线（首次评审）则保持默认的全量提示。
    //
    // 必须放在触发判定之后：早一步算的话，「一条触发规则都没命中、根本不需要评审」
    // 的会话也会被写进 reviewScope，review_gate_status 里就凭空多出一个
    // 并未被要求的复审范围（它同时是「待用的复审指令」，只有真要评审时才算数）。
    let hint = NEEDS_REVIEW_HINT;
    const basis = reviewBasis.get(reviewKey);
    const delta = basis === undefined ? undefined : deltaScope(basis, diff);
    if (delta?.mode === 'narrow') {
      reviewScope.set(sid, { mode: delta.mode, files: delta.files, reason: delta.reason });
      capMap(reviewScope, LIMITS.sessions);
      hint = scopeHint(delta);
      debug('turn-stopping: 复审范围', delta.mode, delta.reason, delta.files.length);
    } else {
      // I1：收窄不了（没有基线 / 基线被淘汰 / 基线里没有可用文件路径）→ 这一轮没有窄范围。
      // 必须清掉上一轮的残留，否则「基线缺失时的孤儿 scope」会一直被当成当前事实报出去。
      reviewScope.delete(sid);
    }

    // 评审已发起但结果还没回来 —— 只在 pre-step（回合进行中）容忍。
    //
    // 为什么不能一刀切：turn-stopping 时回合已经结束，「派发了评审但没结果」
    // 意味着这次调用确实没完成，必须拦（这是 F1 blocker 的保护）。
    // 而 pre-step 是回合进行中，agent 很可能正在等评审结果，此时打断它
    // 只会白扣一次额度——这正是 agent 实测反馈的「先扣预算后看评审」。
    const inFlightOk = budgetKeyOf(deps) === 'pre-step';
    if (inFlightOk && call.unresolved === true && !callCounts) {
      lastStatus.set(sid, {
        ...(lastStatus.get(sid) ?? {}),
        awaitingReview: true,
      });
      debug('turn-stopping: 评审已发起，等待中，不介入');
      return undefined;
    }

    const budgetKey = budgetKeyOf(deps);
    const turnKey = `${budgetKey}::${sid}::${typeof payload?.turn === 'number' ? payload.turn : 'noTurn'}`;
    const usedTurn = turnSteers.get(turnKey) ?? 0;
    const sessionKey = `${budgetKey}::${sid}`;
    const usedSession = sessionSteers.get(sessionKey) ?? 0;
    // 0 是合法配置，但它意味着「一次都不许推回」——门禁形同关闭。
    // 这种情况必须在状态里说清楚，否则外部看到的只是「什么都没发生」。
    if (cfg.gateMaxSteersPerTurn <= 0 || cfg.gateMaxSteersPerSession <= 0) {
      lastStatus.set(sid, {
        ...(lastStatus.get(sid) ?? {}),
        admittedByBudget: true,
        budgetDisabled: true,
      });
      debug('turn-stopping: 预算配置为 0，门禁实际关闭，放行');
      return undefined;
    }
    if (usedTurn >= cfg.gateMaxSteersPerTurn || usedSession >= cfg.gateMaxSteersPerSession) {
      debug('turn-stopping: 预算耗尽，如实放行', { usedTurn, usedSession });
      const which = usedTurn >= cfg.gateMaxSteersPerTurn ? 'per-turn' : 'per-session';
      lastStatus.set(sid, {
        ...(lastStatus.get(sid) ?? {}),
        admittedByBudget: true,
        reason: 'budget-exhausted',
        budget: {
          which,
          usedTurn,
          usedSession,
          perTurn: cfg.gateMaxSteersPerTurn,
          perSession: cfg.gateMaxSteersPerSession,
          bucket: budgetKey,
        },
      });
      // 用非 debug 的 diag：预算耗尽就是「为什么这次不评审」的答案，
      // 只在 debug 通道里写等于让人重新掉进「以为门禁坏了」的坑。
      // 但同一回合每个 pre-step 都会再判一次——同一结论只写一条，其余走 debug。
      const loggedKey = `${turnKey}|${which}`;
      if (!budgetExhaustedLogged.has(loggedKey)) {
        budgetExhaustedLogged.add(loggedKey);
        diag(
          `turn-stopping: 预算耗尽放行 sid=${sid} which=${which}`
          + ` turn=${usedTurn}/${cfg.gateMaxSteersPerTurn} session=${usedSession}/${cfg.gateMaxSteersPerSession} bucket=${budgetKey}`,
        );
      } else {
        debug('turn-stopping: 预算耗尽放行（同回合已记录）', { usedTurn, usedSession, budgetKey });
      }
      return undefined;
    }

    turnSteers.set(turnKey, usedTurn + 1);
    sessionSteers.set(sessionKey, usedSession + 1);
    // 长跑进程下这些 Map 只增不减 = 慢性泄漏，每次写入后收紧
    capMap(turnSteers, LIMITS.turns);
    capMap(sessionSteers, LIMITS.sessions);

    let text = renderGateText(cls.reasons, diff, { ...treeFacts, check: treeCheck });
    // 陪审团拦下时，提示语必须说清「为什么不是再去补一次评审就行」：
    // topped 是边界问题（再补证据也没用），unavailable 是票没投完（要去补票），
    // unclear 是意见分散（要点名分歧点）。默认关闭时这段不会出现。
    if (juryRequired && typeof decision.reason === 'string' && decision.reason.startsWith('jury-')) {
      text += `\n\n**陪审团**：${REASON_TEXT[decision.reason] ?? decision.reason}`
        + `\n票型：${juryAggregate?.verdict ?? 'unavailable'}（${juryVotes.length}/${JURY_SEATS} 票，`
        + `统计 ${JSON.stringify(juryAggregate?.counts ?? {})}）。`
        + '三席（fact / opposition / gap）齐备后用 jury_vote 登记，再收工。';
    }

    // ① 只记录，**不替模型执行评审**。
    //
    // 门禁**不代跑任何命令**，也不替模型发起评审。历史上那条「门禁用 ctx.commands.execute
    // 代跑 /review」的路子已删除：它与模型自己发起会互相叠加（门禁代跑 → 报告回投 →
    // 模型照提示再调一次 → 门禁又判需评审），实测出现无限评审。
    // 现在唯一的发起方是主会话（调 summon_expert 把改动交给代码审查工程师），
    // 门禁只负责判定与记录。
    //
    // 注意：这里必须仍然写状态。否则外部无法区分「按设计不介入」与「门禁坏了」。
    // steer 关闭（发布配置）时另写旧字段 needsManualReview，供仍在读它的外部保留兼容；
    // steer 打开时不写该字段，语义仍是「推回回合」，不冒充「等人手动发起」。
    lastStatus.set(sid, {
      ...(lastStatus.get(sid) ?? {}),
      steered: false,
      needsAgentReview: true,
      ...(cfg.steer === false ? { needsManualReview: true } : {}),
      reviewRoot: scope.root,
      sessionCwd: cwdInfo.cwd,
      tree: { ...treeFacts, check: treeCheck },
      hint,
    });
    if (cfg.steer === false) {
      debug('turn-stopping: 需要评审但不推回（steer 已关）');
      return undefined;
    }
    // ③ 旧行为：把回合推回，要求模型自己评审（0.11 及以前）。
    agent.steer(createSteerMessage(text));
    lastStatus.set(sid, {
      ...(lastStatus.get(sid) ?? {}),
      steered: true,
      turnSteers: usedTurn + 1,
      sessionSteers: usedSession + 1,
    });
    capMap(lastStatus, LIMITS.sessions);
    debug('turn-stopping: 已 steer', cls.reasons);
    return text;
  } catch (error) {
    // 门禁自己坏掉绝不能把回合卡死
    try { debug('turn-stopping 异常，放行', error); } catch { /* ignore */ }
    // 但「按设计放行」与「门禁自己坏了」必须能从外部区分开，否则排查方向完全错：
    // 外部读到的仍是上一轮的 needsAgentReview=true，会以为「只是还没评审」。
    // 所以这条出口同样要：
    //   ① 按 I1 清掉 reviewScope（这一轮什么都没算出来，上一轮的不再是事实）；
    //   ② 写一条可观测状态（skipped:'gate-error' + 错误简述）。
    // 写状态本身**再包一层 try**：状态写失败也绝不能改变放行行为（不能因此抛出去）。
    try {
      reviewScope.delete(sid);
      lastStatus.set(sid, {
        skipped: 'gate-error',
        reviewed: false,
        // 只留一句可检索的简述：堆栈留给 --verbose / debug 通道
        error: String(error?.message ?? error ?? 'unknown').slice(0, 200),
      });
    } catch { /* ignore：写状态失败不能改变放行 */ }
    return undefined;
  }
}

export function statusOf(agentId) {
  const sid = typeof agentId === 'string' && agentId !== '' ? agentId : '*';
  return {
    session: sid,
    last: lastStatus.get(sid) ?? null,
    // 「这个会话改的是哪个项目」：给全部仓库根（最近的在最前）。
    // 长度 > 1 时，last 里的评审只覆盖 repos[0]，其余未覆盖——调用方必须能看见这一点，
    // 否则「审了一个仓库」会被误读成「全部审过」。
    repos: reposSeen.get(sid) ?? [],
    // 被排除掉的「别的会话改的文件」：可见即可信，避免「只审了自己的」变成看不见的行为。
    excludedFiles: authoredExcluded.get(sid) ?? [],
    // 本次复审应收窄到的范围（R16）。null = 还没有可用的基线（首次评审）。
    // 与 repos/excludedFiles 同级：它是会话级事实，不属于某一次判定的 last。
    reviewScope: reviewScope.get(sid) ?? null,
    // 「本次评审该审哪棵树」：{ cwd, source, header, root, stale, check }。
    // 与 last 平行存在的原因同上：last 有十几个分支各自覆盖写，逐处补字段必漏；
    // 而「该审哪棵树」在任何分支下都成立，外部随时可读。
    // check = 本回合树校验结论（required/enforced/degraded/ok/matched/reason）：
    // degraded=true 表示**没拦住**（只提示），读的人必须能分辨这一点，不能当成「校验通过」。
    tree: sessionTree.get(sid) ?? null,
    spanning: (reposSeen.get(sid) ?? []).length > 1,
    budgets: {
      turnSteers: Object.fromEntries(turnSteers),
      sessionSteers: Object.fromEntries(sessionSteers),
    },
    // 键是 (session, root) 复合键（reviewKeyOf 用 NUL 分隔）→ 拆开给外部看，
    // 否则排障时只看到一串拼起来的字符串，分不清是「哪个会话的哪个仓库」。
    reviewedDigests: Object.fromEntries(
      [...reviewedDigest].map(([k, v]) => {
        const [session, root] = String(k).split('\u0000');
        return [k, { session, root, digest: String(v?.digest ?? '').slice(0, 12), turn: v?.turn }];
      }),
    ),
  };
}

export function clearGateState() {
  reviewedDigest.clear();
  turnSteers.clear();
  sessionSteers.clear();
  lastStatus.clear();
  budgetExhaustedLogged.clear();
  reposSeen.clear();
  sessionTree.clear();
  authoredExcluded.clear();
  reviewBasis.clear();
  reviewScope.clear();
  lastDiff.clear();
}

/**
 * 本会话最近一次成功取证得到的 diff 摘要（jury_vote 绑定票用）。
 * 没有 = 本会话还没被门禁看到过改动 → 票没有版本可绑，必须拒绝入箱。
 */
export function lastDiffOf(agentId) {
  const sid = typeof agentId === 'string' && agentId !== '' ? agentId : '*';
  return lastDiff.get(sid) ?? null;
}

/**
 * 陪审团状态（进 lastStatus / status 工具）。
 *
 * 只放「判决用了什么」的事实：票数、聚合判决、门槛、原因。
 * 票的正文（每票 reason）不进状态——那是评审报告的内容，状态只回答「够不够票、判成什么」。
 */
function juryStatusOf(votes, aggregate, required, digest, invalidReason = '') {
  const list = Array.isArray(votes) ? votes : [];
  return {
    required: required === true,
    seats: JURY_SEATS,
    cast: list.length,
    verdict: aggregate?.verdict ?? 'unavailable',
    need: aggregate?.need ?? 0,
    counts: aggregate?.counts ?? {},
    reason: aggregate?.reason ?? '',
    // 当前这版 diff 的摘要 + 每票绑定的摘要：不一致时排障要能直接看出来。
    digest: typeof digest === 'string' ? digest : null,
    invalid: invalidReason !== '' ? invalidReason : null,
    votes: list.map((vote) => ({
      role: vote.role,
      verdict: vote.verdict,
      ...(vote.boundary ? { boundary: vote.boundary } : {}),
      ...(vote.basis ? { basis: vote.basis } : {}),
      ...(vote.digest ? { digest: vote.digest } : {}),
    })),
  };
}
