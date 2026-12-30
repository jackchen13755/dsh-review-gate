import test from 'node:test';
import assert from 'node:assert/strict';

import { createSpinGuard, signatureOf, waitAgentOutcome } from '../lib/spin-guard.mjs';

function mainAgent(id = 'session-main') {
  return { id, session: { id, header: { id, delegationDepth: 0 } } };
}

const okResult = { isError: false };
const textDecision = (text) => ({ kind: 'accept', content: [{ type: 'text', text }] });
const waitExec = (agent = mainAgent(), timeoutMs = 10000) => ({
  name: 'wait_agent',
  arguments: { timeout_ms: timeoutMs },
  agent,
});
const timedOutDecision = (timedOut = true) => textDecision(JSON.stringify({ timedOut }));

test('wait_agent 签名忽略 timeout_ms：换超时反复等算同一调用', () => {
  assert.equal(
    signatureOf('wait_agent', { timeout_ms: 10000 }),
    signatureOf('wait_agent', { timeout_ms: 150000 }),
  );
});

test('waitAgentOutcome：timedOut true=stalled，false=input，非该工具=undefined', () => {
  assert.equal(waitAgentOutcome('wait_agent', '{"timedOut":true}'), 'stalled');
  assert.equal(waitAgentOutcome('wait_agent', '{"timedOut": false}'), 'input');
  assert.equal(waitAgentOutcome('bash', '{"timedOut":true}'), undefined);
  assert.equal(waitAgentOutcome('wait_agent', 'garbage'), undefined);
});

test('session-dee462f0 回归：两次 wait_agent 超时（即使中间夹着别的成功调用）→ 触发防打转', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  // 第一次 wait_agent 返回 timedOut：第 1 次空等不提醒
  assert.equal(guard.onPostToolUse(waitExec(agent, 10000), okResult, timedOutDecision(true)), undefined);
  // 中间发消息/查状态等调用不重置「无新输入的等待」计数
  guard.onPostToolUse({ name: 'send_message', arguments: { agent: 'agent-1', message: 'x' }, agent }, okResult, textDecision('{"messageId":"m1"}'));
  guard.onPostToolUse({ name: 'list_agents', arguments: {}, agent }, okResult, textDecision('{"agents":[]}'));
  // 第二次超时 → 排队提醒
  const second = guard.onPostToolUse(waitExec(agent, 60000), okResult, timedOutDecision(true));
  assert.equal(second?.steerQueued, true, '第二次空等必须触发提醒');
  assert.match(second.reason, /wait_agent.*2 次超时/);
  const steer = guard.onPreStep({ agent, turn: 1, step: 2 });
  assert.match(steer?.steer ?? '', /防打转 dsh-spin-guard/);
  assert.match(steer.steer, /不要换 timeout 反复/);
});

test('wait_agent 拿到新输入（timedOut:false）会清空空等计数', () => {
  const guard = createSpinGuard({});
  const agent = mainAgent();
  guard.onPostToolUse(waitExec(agent, 10000), okResult, timedOutDecision(true));
  guard.onPostToolUse(waitExec(agent, 20000), okResult, timedOutDecision(false));
  guard.onPostToolUse(waitExec(agent, 30000), okResult, timedOutDecision(true));
  assert.equal(guard.onPreStep({ agent, turn: 1 }), undefined, '中间有输入就不算连续空等');
});

test('空等也计入连续无进展 streak', () => {
  const guard = createSpinGuard({ stalledPollThreshold: 99, nonProgressThreshold: 5 });
  const agent = mainAgent();
  for (let i = 1; i <= 4; i++) {
    assert.equal(guard.onPostToolUse(waitExec(agent, 10000 + i), okResult, timedOutDecision(true)), undefined);
  }
  const fifth = guard.onPostToolUse(waitExec(agent, 20000), okResult, timedOutDecision(true));
  assert.equal(fifth?.steerQueued, true);
  assert.match(fifth.reason, /连续 5 次工具调用没有进展/);
});
