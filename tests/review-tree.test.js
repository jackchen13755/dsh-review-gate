/**
 * 「评审必须审对工作树」——判据纯函数 + 门禁接线 + 简报。
 *
 * 报障背景（2026-12-10，用户）：codereview 子 Agent 在 worktree 场景反复看错分支，
 * 导致同一交付物被无限 review。根因是评审证据只看「有没有让代码审查工程师看过」，
 * 不看「它看的是不是当前这棵树」——会话切过目录后 header.cwd 仍是创建时的旧目录。
 *
 * 三条契约，每条都要有正反两侧：
 *  ① stale=true + 召唤参数里出现 live cwd/toplevel → **算证据**（放行）
 *  ② stale=true + 参数里没有出现          → **不算证据**（拦，reason=wrong-tree，且提示写清 workdir）
 *  ③ stale=false / 拿不到参数文本          → **行为不变 / 降级为只提示不拦**（不许假装拦住）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  argumentsTextOf,
  checkReviewTree,
  mentionsTree,
  normalizeTreePath,
  TREE_CHECK_TEXT,
  treeTargetsOf,
} from '../lib/review-tree.js';
import { decideReview, REASON_TEXT } from '../lib/verdict.js';
import { gitRootOf } from '../lib/evidence.js';
import { renderBrief } from '../lib/brief.js';
import { applyConfig } from '../lib/config.js';
import { clearGateState, handleTurnStopping, statusOf } from '../lib/gate.js';

// ------------------------------------------------------------------ 夹具

const HEADER_CWD = '/w/main';
const LIVE_CWD = '/w/wt/feat';

function makeAgent({ id = 's1', cwd = HEADER_CWD, events = [] } = {}) {
  const steered = [];
  return {
    id,
    steered,
    session: { header: { cwd, delegationDepth: 0 }, snapshotEvents: () => events },
    steer: (m) => steered.push(m),
  };
}

/** 唯一评审证据：主会话召唤「代码审查工程师」。task 里可选写不写 workdir。 */
const reviewCall = (turn, { workdir } = {}, callId = 'c1') => {
  const args = { expert: '代码审查工程师', task: workdir ? `工作目录 ${workdir}，评审本次改动` : '审查未提交的更改' };
  return {
    type: 'tool/call',
    data: { turn, step: 1, callId, name: 'summon_expert', arguments: JSON.stringify(args) },
  };
};

const reviewResult = (turn, callId = 'c1') => ({
  type: 'tool/result',
  data: { turn, step: 2, message: { role: 'tool', source: { kind: 'tool', callId }, content: [{ type: 'text', text: '完成' }] } },
});

const configDiff = (digest = 'T1') => ({
  available: true,
  digest,
  files: [{ path: 'package.json', status: 'M', added: ['  "x": 1'], removed: [] }],
  totals: { added: 1, removed: 0 },
});

const journalUnknown = async () => ({ verdict: 'unknown' });

function setup(overrides = {}) {
  clearGateState();
  applyConfig({ gate: true, gateMaxSteersPerTurn: 1, gateMaxSteersPerSession: 3, steer: true, ...overrides });
}

/**
 * 跑一次 turn-stopping。
 * gitRoot 注入固定 toplevel（**不跑真实 git**，符合约束）；repoRoot 给 undefined
 * 以免去读本机观察记录，让评审范围就是会话目录。
 */
async function runGate(agent, turn, deps = {}) {
  return handleTurnStopping(
    { agent, turn },
    {
      liveCwd: () => LIVE_CWD,
      gitRoot: async () => LIVE_CWD,
      repoRoot: async () => undefined,
      collectDiff: async () => configDiff(),
      readJournal: journalUnknown,
      ...deps,
    },
  );
}

// ------------------------------------------------------------------ 纯函数：路径归一化

test('normalizeTreePath：去掉全部尾斜杠（否则 /x/y/ 与 /x/y 会被判成两棵树）', () => {
  assert.equal(normalizeTreePath('/w/wt/feat/'), '/w/wt/feat');
  assert.equal(normalizeTreePath('/w/wt/feat///'), '/w/wt/feat');
  assert.equal(normalizeTreePath('  /w/wt/feat  '), '/w/wt/feat');
  assert.equal(normalizeTreePath('/'), '/', '根目录不能被剥成空串');
});

test('normalizeTreePath：非字符串 / 空串一律 undefined（不知道，不是空路径）', () => {
  for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
    assert.equal(normalizeTreePath(bad), undefined, `输入 ${JSON.stringify(bad)} 必须归一成 undefined`);
  }
});

test('treeTargetsOf：cwd 与 toplevel 都收；相同则去重', () => {
  assert.deepEqual(treeTargetsOf({ cwd: '/w/wt/feat', root: '/w/wt/feat' }), ['/w/wt/feat']);
  assert.deepEqual(treeTargetsOf({ cwd: '/w/repo/lib', root: '/w/repo/' }), ['/w/repo/lib', '/w/repo']);
  assert.deepEqual(treeTargetsOf({}), []);
  assert.deepEqual(treeTargetsOf(undefined), []);
});

test('treeTargetsOf：门禁自己算出的评审根（reviewRoot）也算可接受的树', () => {
  // 会话 cwd 不是仓库时 reviewRoot 会回落到写入根/仓库根；判据只认 cwd 就会误拦
  assert.deepEqual(
    treeTargetsOf({ cwd: '/w/wt/feat', root: '/w/wt/feat', reviewRoot: '/w/repo' }),
    ['/w/wt/feat', '/w/repo'],
  );
  assert.deepEqual(treeTargetsOf({ cwd: '/w/repo', reviewRoot: '/w/repo/' }), ['/w/repo'], '重复要去掉');
});

// ------------------------------------------------------------------ 纯函数：参数文本与路径匹配

test('argumentsTextOf：字符串原样、对象转 JSON、其余视为「拿不到参数文本」', () => {
  assert.equal(argumentsTextOf({ arguments: '{"expert":"x"}' }), '{"expert":"x"}');
  assert.match(argumentsTextOf({ arguments: { workdir: '/w/wt/feat' } }), /\/w\/wt\/feat/);
  for (const bad of [undefined, null, '', '   ', 42, true]) {
    assert.equal(argumentsTextOf({ arguments: bad }), undefined, `arguments=${JSON.stringify(bad)} 必须算「拿不到」`);
  }
  assert.equal(argumentsTextOf(undefined), undefined);
});

test('mentionsTree（正）：workdir= / JSON 值 / 树内文件路径都算命中', () => {
  assert.equal(mentionsTree('workdir=/w/wt/feat 评审改动', '/w/wt/feat'), true);
  assert.equal(mentionsTree('"task":"工作目录 /w/wt/feat"', '/w/wt/feat'), true);
  assert.equal(mentionsTree('先看 /w/wt/feat/lib/gate.js', '/w/wt/feat'), true, '树内文件路径也算指向这棵树');
  assert.equal(mentionsTree('/w/wt/feat', '/w/wt/feat/'), true, '目标带尾斜杠也要命中');
  assert.equal(mentionsTree('/w/wt/feat', '/w/wt/feat'), true, '整串就是路径');
});

test('mentionsTree（反）：路径边界必须成立，/x/w/repo 不是 /w/repo，feat2 不是 feat', () => {
  assert.equal(mentionsTree('/x/w/repo/lib/a.js', '/w/repo'), false, '纯子串会把别的树当成这棵');
  assert.equal(mentionsTree('workdir=/w/wt/feat2', '/w/wt/feat'), false);
  assert.equal(mentionsTree('workdir=/w/wt/feat-old', '/w/wt/feat'), false);
  assert.equal(mentionsTree('', '/w/wt/feat'), false);
  assert.equal(mentionsTree('workdir=/w/wt/feat', undefined), false);
  assert.equal(mentionsTree(undefined, '/w/wt/feat'), false);
});

// ------------------------------------------------------------------ 纯函数：三态判定矩阵

test('checkReviewTree：没切过目录（stale=false）→ 不要求证明，行为不变', () => {
  const r = checkReviewTree({ stale: false, cwd: LIVE_CWD, root: LIVE_CWD, call: { arguments: '不需要路径' } });
  assert.equal(r.required, false);
  assert.equal(r.enforced, false);
  assert.equal(r.degraded, false);
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'not-stale');
});

test('checkReviewTree（正）：stale + 参数含 live cwd → 证据成立（enforced 且 ok）', () => {
  const r = checkReviewTree({
    stale: true,
    cwd: LIVE_CWD,
    root: '/w/wt/feat-root',
    call: { arguments: `{"expert":"代码审查工程师","task":"workdir=${LIVE_CWD}"}` },
  });
  assert.equal(r.required, true);
  assert.equal(r.enforced, true, '拿到了参数文本 → 必须真的能拦');
  assert.equal(r.degraded, false);
  assert.equal(r.ok, true);
  assert.deepEqual(r.matched, [LIVE_CWD]);
  assert.equal(r.reason, 'matched');
});

test('checkReviewTree（反）：stale + 参数不含 → 证据不成立（ok=false）', () => {
  const r = checkReviewTree({
    stale: true,
    cwd: LIVE_CWD,
    root: '/w/wt/feat-root',
    call: { arguments: '{"expert":"代码审查工程师","task":"审查未提交的更改"}' },
  });
  assert.equal(r.enforced, true);
  assert.equal(r.degraded, false);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'mismatch');
});

test('checkReviewTree：只写到 toplevel（不是 cwd 字面量）也算命中', () => {
  const r = checkReviewTree({
    stale: true,
    cwd: '/w/repo/lib',
    root: '/w/repo',
    call: { arguments: 'workdir=/w/repo' },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.matched, ['/w/repo']);
});

test('checkReviewTree：拿不到参数文本 → **降级**（ok=true / enforced=false），不假装拦住', () => {
  for (const call of [{ arguments: undefined }, { arguments: '' }, undefined]) {
    const r = checkReviewTree({ stale: true, cwd: LIVE_CWD, root: LIVE_CWD, call });
    assert.equal(r.required, true);
    assert.equal(r.degraded, true, '拿不到参数文本必须标成降级');
    assert.equal(r.enforced, false, '降级时不能声称拦得住');
    assert.equal(r.ok, true, '降级不能导致拒绝');
    assert.equal(r.reason, 'no-arguments');
  }
});

test('checkReviewTree：stale 但没有可比对的路径 → 降级（no-targets）', () => {
  const r = checkReviewTree({ stale: true, cwd: undefined, root: '', call: { arguments: 'workdir=/w/wt/feat' } });
  assert.equal(r.required, true);
  assert.equal(r.degraded, true);
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'no-targets');
});

test('checkReviewTree：stale 必须是布尔 true（"true" 字符串不算，不能拿脏输入触发拦截）', () => {
  assert.equal(checkReviewTree({ stale: 'true', cwd: LIVE_CWD, call: {} }).required, false);
  assert.equal(checkReviewTree({ stale: 1, cwd: LIVE_CWD, call: {} }).required, false);
});

test('checkReviewTree：每种结论都有给人看的解释（不许沉默）', () => {
  for (const key of ['not-stale', 'no-targets', 'no-arguments', 'matched', 'mismatch']) {
    assert.equal(typeof TREE_CHECK_TEXT[key], 'string');
    assert.ok(TREE_CHECK_TEXT[key].length > 0, `${key} 必须有解释文本`);
  }
});

// ------------------------------------------------------------------ 判决层：wrong-tree 必须可达且可解释

test('verdict：treeOk=false → reviewed=false / reason=wrong-tree（且有解释文本）', () => {
  const d = decideReview({ eventsAvailable: true, callSeen: true, resultOk: true, treeOk: false });
  assert.deepEqual(d, { reviewed: false, reason: 'wrong-tree' });
  assert.match(REASON_TEXT['wrong-tree'], /workdir/);
});

test('verdict（正）：treeOk=true / undefined 都不影响既有通过路径', () => {
  assert.deepEqual(decideReview({ callSeen: true, resultOk: true, treeOk: true }), { reviewed: true, reason: 'ok' });
  assert.deepEqual(decideReview({ callSeen: true, resultOk: true, treeOk: undefined }), { reviewed: true, reason: 'ok' });
});

test('verdict：调用了但失败仍优先报 call-failed（不把失败说成审错树）', () => {
  assert.deepEqual(decideReview({ callSeen: false, resultOk: false, treeOk: false }), { reviewed: false, reason: 'call-failed' });
});

// ------------------------------------------------------------------ 门禁接线：三条契约

test('门禁（正）：stale + 参数里写了 live cwd → 放行，状态里记下审的是哪棵树', async () => {
  setup();
  const agent = makeAgent({ events: [reviewCall(1, { workdir: LIVE_CWD }), reviewResult(1)] });
  const text = await runGate(agent, 1);

  assert.equal(text, undefined, '证据成立就不该推回');
  assert.equal(agent.steered.length, 0);
  const st = statusOf(agent.id);
  assert.equal(st.last.reviewed, true);
  assert.equal(st.last.reason, 'ok');
  assert.equal(st.last.tree.check.reason, 'matched');
  assert.equal(st.last.tree.check.degraded, false);
  // R1：门禁状态里必须能看出「实时目录 / 来源 / 旧目录 / toplevel」
  assert.equal(st.tree.cwd, LIVE_CWD);
  assert.equal(st.tree.source, 'live');
  assert.equal(st.tree.stale, true);
  assert.equal(st.tree.header, HEADER_CWD);
  assert.equal(st.tree.root, LIVE_CWD);
});

test('门禁（反）：stale + 参数里没有这棵树 → 拦下，reason=wrong-tree，提示写清 workdir', async () => {
  setup();
  const agent = makeAgent({ events: [reviewCall(1, {}), reviewResult(1)] });
  const text = await runGate(agent, 1);

  assert.ok(text, '必须推回');
  assert.equal(agent.steered.length, 1);
  const st = statusOf(agent.id);
  assert.equal(st.last.reviewed, false);
  assert.equal(st.last.reason, 'wrong-tree', '必须给出可解释的原因，不能只说 no-call');
  assert.equal(st.last.needsAgentReview, true);
  assert.equal(st.last.tree.check.reason, 'mismatch');
  assert.match(text, /workdir=\/w\/wt\/feat/, '提示必须给出可直接抄的 workdir');
  assert.match(text, /wrong-tree/, '提示必须说明为什么这次不算证据');
  assert.match(text, /git rev-parse --show-toplevel/, '要求专家先核对树，而不是相信 header');
});

test('门禁（回归）：stale=false 时同一段「不含路径」的参数照旧算证据（行为不变）', async () => {
  setup();
  const agent = makeAgent({ events: [reviewCall(1, {}), reviewResult(1)] });
  const text = await runGate(agent, 1, { liveCwd: () => HEADER_CWD, gitRoot: async () => HEADER_CWD });

  assert.equal(text, undefined, '没切过目录就不该因为「没写 workdir」被拦');
  const st = statusOf(agent.id);
  assert.equal(st.last.reviewed, true);
  assert.equal(st.tree.stale, false);
  assert.equal(st.tree.check.required, false);
  assert.equal(st.tree.check.enforced, false, 'stale=false 时不得启用拦截');
});

test('门禁（降级）：stale + 参数无法读成文本 → 只提示不拦，且状态标 degraded', async () => {
  setup();
  // 循环引用的 arguments：expert 读得出来（认人成立），但 JSON.stringify 抛错 ⇒ 参数文本不可得。
  // 这正是「降级」的边界形状：能证明「调了评审」，不能证明「审的是哪棵树」。
  const args = { expert: '代码审查工程师', task: '审查未提交的更改' };
  args.self = args;
  const agent = makeAgent({
    events: [
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c9', name: 'summon_expert', arguments: args } },
      reviewResult(1, 'c9'),
    ],
  });

  const text = await runGate(agent, 1);
  assert.equal(text, undefined, '降级必须放行（不许假装拦住）');
  const st = statusOf(agent.id);
  assert.equal(st.last.reviewed, true);
  assert.equal(st.tree.check.degraded, true);
  assert.equal(st.tree.check.reason, 'no-arguments');
  assert.equal(st.tree.check.enforced, false);
});

test('门禁（防误拦）：参数里写的是门禁自己算出的评审根（≠ live cwd）→ 照旧算证据', async () => {
  setup();
  // 改动实际落在另一个工作树（写入根 /w/wt/other），live cwd 仍是 /w/wt/feat。
  // 这时专家按 reviewRoot 取证才是对的 —— 判据若不接受它，就会误拦一次正确的评审。
  const agent = makeAgent({ events: [reviewCall(1, { workdir: '/w/wt/other' }), reviewResult(1)] });
  const text = await runGate(agent, 1, { repoRoot: async () => '/w/wt/other' });

  assert.equal(text, undefined, '写在评审根上的评审必须被接受');
  const st = statusOf(agent.id);
  assert.equal(st.last.reviewed, true);
  assert.equal(st.tree.reviewRoot, '/w/wt/other');
  assert.deepEqual(st.tree.check.matched, ['/w/wt/other']);
});

test('门禁（反）：stale 且完全没评审 → 仍是 no-call（新闸不能改写既有原因）', async () => {
  setup();
  const agent = makeAgent({ events: [] });
  const text = await runGate(agent, 1);
  assert.ok(text);
  assert.equal(statusOf(agent.id).last.reason, 'no-call');
});

// ------------------------------------------------------------------ R1：简报里也要写清该审哪棵树

test('简报（正）：stale 时必须写 workdir=<live cwd>，并点名旧目录', () => {
  const text = renderBrief(
    { available: true, files: [{ path: 'package.json', status: 'M', added: ['  "x": 1'], removed: [] }], totals: { added: 1, removed: 0 } },
    { reasons: ['config'], tree: { cwd: LIVE_CWD, source: 'live', header: HEADER_CWD, root: LIVE_CWD, stale: true } },
  );
  assert.match(text, /评审目录（实时）：`\/w\/wt\/feat`/);
  assert.match(text, /工作树根（git toplevel）：`\/w\/wt\/feat`/);
  assert.match(text, /workdir=\/w\/wt\/feat/);
  assert.match(text, /header\.cwd=`\/w\/main`/, '必须指出 header 只是旧值');
});

test('简报（回归）：不传 tree 时输出与旧版一致（不凭空多一行）', () => {
  const snapshot = { available: true, files: [], totals: { added: 0, removed: 0 } };
  assert.equal(renderBrief(snapshot), '# 评审取证：没有未提交改动\n\n工作区干净，无需评审。');
  assert.doesNotMatch(renderBrief(snapshot, { tree: {} }), /评审目录/);
  const clean = renderBrief({ available: true, files: [], totals: { added: 0, removed: 0 } }, { tree: { cwd: LIVE_CWD, stale: false } });
  assert.match(clean, /评审目录（实时）：`\/w\/wt\/feat`/);
  assert.doesNotMatch(clean, /workdir=/, '没切过目录就不该要求 workdir');
});

// ------------------------------------------------------------------ toplevel 取值：不许把对象 String 成假路径

test('gitRootOf：两种 runner 形状都要取到真路径（旧实现返回 "[object Object]"）', async () => {
  const fromObject = await gitRootOf('/w/wt/feat', { runner: async () => ({ ok: true, stdout: '/w/wt/feat\n' }) });
  assert.equal(fromObject, '/w/wt/feat');

  const fromString = await gitRootOf('/w/wt/feat', { runner: async () => '/w/wt/feat\n' });
  assert.equal(fromString, '/w/wt/feat');

  const failed = await gitRootOf('/nope', { runner: async () => ({ ok: false, stdout: '' }) });
  assert.equal(failed, undefined, 'git 失败必须是 undefined，不能是假路径');

  const badShape = await gitRootOf('/nope', { runner: async () => ({ stdout: 42 }) });
  assert.equal(badShape, undefined);

  const empty = await gitRootOf('/nope', { runner: async () => ({ ok: true, stdout: '   \n' }) });
  assert.equal(empty, undefined);
});

test('gitRootOf：任何返回值都不许是 "[object Object]"（这会静默污染「该审哪棵树」）', async () => {
  const r = await gitRootOf('/w/wt/feat', { runner: async () => ({ ok: true, stdout: '/w/wt/feat' }) });
  assert.notEqual(r, '[object Object]');
  assert.doesNotMatch(String(r), /object Object/);
});
