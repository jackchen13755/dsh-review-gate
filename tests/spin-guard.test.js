import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../lib/index.js';
import {
  buildSpinSteerText,
  createSpinGuard,
  httpErrorStatus,
  isToolFailure,
  lastExitCode,
  normalizeConfig,
  signatureOf,
} from '../lib/spin-guard.mjs';

function mainAgent(id = 'session-main') {
  return { id, session: { id, header: { id, delegationDepth: 0 } } };
}

function subAgent(id = 'child-1') {
  return { id, session: { id, header: { id, delegationDepth: 1, origin: 'subagent' } } };
}

const okResult = { isError: false };
const okDecision = (text = 'ok') => ({ kind: 'accept', content: [{ type: 'text', text }] });
const exitCodeDecision = (code) => ({ kind: 'accept', content: [{ type: 'text', text: `output\n[exit code: ${code}]` }] });

function bashExec(command, agent = mainAgent(), extra = {}) {
  return { name: 'bash', arguments: { command, description: 'desc' }, agent, ...extra };
}

test('同一 bash 命令失败 2 次 → 下一步 pre-step 注入防打转提醒', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  const exec = bashExec('npm test', agent);
  const first = guard.onPostToolUse(exec, okResult, exitCodeDecision(1));
  assert.equal(first, undefined, '第一次失败不提醒');
  const second = guard.onPostToolUse(exec, okResult, exitCodeDecision(1));
  assert.equal(second?.steerQueued, true, '同一调用失败第 2 次应排队提醒');
  assert.match(second.reason, /同一调用.*失败 2 次/);

  const decision = guard.onPreStep({ agent, turn: 1, step: 2 });
  assert.match(decision?.steer ?? '', /防打转 dsh-spin-guard/);
  assert.match(decision.steer, /ask_user_question/);
  assert.match(decision.steer, /已知 \/ 卡点 \/ 可选方案/);
  assert.equal(guard.onPreStep({ agent, turn: 1, step: 3 }), undefined, '提醒只注入一次');
});

test('bash description / timeoutMs 变化不影响签名；command 变化是新签名', () => {
  const a = signatureOf('bash', { command: 'pnpm test', description: 'run tests', timeoutMs: 1000 });
  const b = signatureOf('bash', { description: 'run tests again', timeoutMs: 99999, command: 'pnpm test' });
  const c = signatureOf('bash', { command: 'pnpm lint' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('连续 5 次不同调用失败（无进展）→ 触发提醒', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  for (let i = 1; i <= 4; i++) {
    assert.equal(guard.onPostToolUse(bashExec(`cmd-${i}`, agent), okResult, exitCodeDecision(1)), undefined, `第 ${i} 次不提醒`);
  }
  const fifth = guard.onPostToolUse(bashExec('cmd-5', agent), okResult, exitCodeDecision(1));
  assert.equal(fifth?.steerQueued, true);
  assert.match(fifth.reason, /连续 5 次工具调用没有进展/);
});

test('同一成功调用反复执行也算无进展：第 5 次重复（第 6 次调用）触发', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  const exec = bashExec('git status', agent);
  for (let i = 1; i <= 5; i++) {
    assert.equal(guard.onPostToolUse(exec, okResult, okDecision()), undefined, `第 ${i} 次调用不提醒（首次是正常调用）`);
  }
  const sixth = guard.onPostToolUse(exec, okResult, okDecision());
  assert.equal(sixth?.steerQueued, true);
});

test('成功且不同的调用不触发；ask_user_question 清空计数', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  for (let i = 1; i <= 4; i++) guard.onPostToolUse(bashExec(`cmd-${i}`, agent), okResult, exitCodeDecision(1));
  guard.onPostToolUse({ name: 'ask_user_question', arguments: { questions: [] }, agent }, okResult, okDecision());
  for (let i = 1; i <= 4; i++) {
    assert.equal(guard.onPostToolUse(bashExec(`next-${i}`, agent), okResult, exitCodeDecision(1)), undefined, '用户介入后重新计数');
  }
  assert.equal(guard.onPreStep({ agent, turn: 1 }), undefined, '未到阈值不提醒');
});

test('子会话旁路：连续失败永不触发', () => {
  const guard = createSpinGuard({});
  const agent = subAgent();
  for (let i = 1; i <= 8; i++) {
    assert.equal(guard.onPostToolUse(bashExec(`cmd-${i}`, agent), okResult, exitCodeDecision(1)), undefined);
  }
  assert.equal(guard.onPreStep({ agent, turn: 1 }), undefined);
});

test('每回合最多提醒 maxSteersPerTurn 次，换回合后重新计数', () => {
  const guard = createSpinGuard({ maxSteersPerTurn: 2 });
  const agent = mainAgent();
  const fail = (cmd) => guard.onPostToolUse(bashExec(cmd, agent), okResult, exitCodeDecision(1));
  fail('x'); assert.equal(fail('x')?.steerQueued, true);
  assert.ok(guard.onPreStep({ agent, turn: 1 })?.steer);
  fail('x'); assert.equal(fail('x')?.steerQueued, true);
  assert.ok(guard.onPreStep({ agent, turn: 1 })?.steer);
  fail('x'); assert.equal(fail('x'), undefined, '本回合额度已满');
  assert.equal(guard.onPreStep({ agent, turn: 1 }), undefined);
  // 新回合重置额度（真实会话里新回合先是 pre-step，再到工具调用）
  guard.onPreStep({ agent, turn: 2 });
  fail('y'); assert.equal(fail('y')?.steerQueued, true);
  assert.ok(guard.onPreStep({ agent, turn: 2 })?.steer);
});

test('enabled=false 时完全不介入', () => {
  const guard = createSpinGuard({ enabled: false });
  const agent = mainAgent();
  assert.equal(guard.onPostToolUse(bashExec('a', agent), okResult, exitCodeDecision(1)), undefined);
  assert.equal(guard.onPostToolUse(bashExec('a', agent), okResult, exitCodeDecision(1)), undefined);
  assert.equal(guard.onPreStep({ agent, turn: 1 }), undefined);
});

test('失败判定：isError / block / 非零退出码 / 零退出码', () => {
  assert.equal(isToolFailure(okDecision(), { isError: true }, ''), true);
  assert.equal(isToolFailure({ kind: 'block' }, okResult, ''), true);
  assert.equal(isToolFailure(okDecision(), okResult, 'x\n[exit code: 2]'), true);
  assert.equal(isToolFailure(okDecision(), okResult, 'x\n[exit code: 0]'), false);
  assert.equal(lastExitCode('no code here'), undefined);
  assert.equal(lastExitCode('[exit code: 0]\n[exit code: 7]\n[exit code: 0]'), 0, '取最后一个');
});

test('HTTP 4xx/5xx 结果即使 isError=false 也算失败（fetch_page 422 场景）', () => {
  const body422 = 'HTTP 422\n\n{"errors":[{"message":"Can\'t verify CSRF token authenticity."}]}';
  assert.equal(httpErrorStatus(body422), 422);
  assert.equal(httpErrorStatus('HTTP 200\n\nOK'), undefined);
  assert.equal(httpErrorStatus('错误里提到 HTTP 500 但不在开头'), undefined);
  assert.equal(isToolFailure(okDecision(body422), okResult, body422, 'fetch_page'), true);
  assert.equal(isToolFailure(okDecision('HTTP 200 ok'), okResult, 'HTTP 200 ok', 'fetch_page'), false);
  assert.equal(isToolFailure(okDecision(body422), okResult, body422, 'bash'), false, 'bash 文本里的 HTTP 字样不参与（退出码另有判据）');
});

test('fetch_page 连续两次 HTTP 422 → 排入防打转提醒', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  const body422 = 'HTTP 422\n\n{"errors":[{"message":"Can\'t verify CSRF token authenticity."}]}';
  const exec = { name: 'fetch_page', arguments: { url: 'https://gitlab.sgrl.io/api/graphql' }, agent };
  const first = guard.onPostToolUse(exec, okResult, okDecision(body422));
  assert.equal(first, undefined);
  const second = guard.onPostToolUse(exec, okResult, okDecision(body422));
  assert.equal(second?.steerQueued, true);
  assert.match(second.reason, /同一调用（fetch_page）已失败 2 次/);
});

test('签名：工具名 + 规范化参数（key 顺序无关）', () => {
  assert.equal(signatureOf('read', '{"file_path":"/a","offset":1}'), signatureOf('read', { offset: 1, file_path: '/a' }));
});

test('steer 文案包含防打转与 ask_user_question', () => {
  const text = buildSpinSteerText('同一调用（bash）已失败 2 次');
  assert.match(text, /防打转/);
  assert.match(text, /ask_user_question/);
});

test('wiring：apply 挂上 agent/pre-step 与 tools/post-execute，失败 2 次会 steer', async () => {
  const registered = [];
  const ctx = {
    on(name, fn) { registered.push({ name, fn }); return () => {}; },
    effect(fn) { const d = fn(); return () => (typeof d === 'function' ? d() : undefined); },
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { gate: false, spinGuard: { enabled: true, duplicateFailThreshold: 2, nonProgressThreshold: 5 } });

  const preSeam = registered.find((r) => r.name === 'agent/pre-step');
  const postSeam = registered.find((r) => r.name === 'tools/post-execute');
  assert.ok(preSeam, '必须挂上 agent/pre-step');
  assert.ok(postSeam, '必须挂上 tools/post-execute');

  const steered = [];
  const agent = {
    id: 'spin-wiring-1',
    steer(message) { steered.push(message); },
    session: { id: 'spin-wiring-1', header: { cwd: '/tmp', delegationDepth: 0 }, snapshotEvents: () => [] },
  };
  const exec = { name: 'bash', arguments: { command: 'false' }, agent };
  const finalDecision = exitCodeDecision(1);
  const runPost = () => postSeam.fn(exec, { isError: false }, async () => finalDecision);
  await runPost();
  assert.equal(steered.length, 0);
  await runPost();
  await preSeam.fn({ agent, turn: 1, step: 3 }, async () => undefined);
  assert.equal(steered.length, 1, 'retry 失败后应注入一条 steer');
  assert.match(steered[0]?.content?.[0]?.text ?? '', /ask_user_question/);
  assert.equal(steered[0]?.source?.kind, 'spin-guard');
});

test('配置归一化：默认 2 次失败 / 连续 5 次 / 每回合 2 次', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.duplicateFailThreshold, 2);
  assert.equal(cfg.nonProgressThreshold, 5);
  assert.equal(cfg.maxSteersPerTurn, 2);
  assert.equal(cfg.enabled, true);
});
