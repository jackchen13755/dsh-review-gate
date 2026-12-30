import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { handleTurnStopping, clearGateState, statusOf } from '../lib/gate.js';
import { applyConfig } from '../lib/config.js';
import { apply } from '../lib/index.js';
import { toLosslessJson } from '../lib/json-safe.js';

function losslessViolations(value, at = '$') {
  const bad = [];
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return [at];
  if (typeof value === 'number' && !Number.isFinite(value)) return [at];
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) {
      value.forEach((item, i) => bad.push(...losslessViolations(item, `${at}[${i}]`)));
    } else {
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) bad.push(`${at}.${key}`);
        else bad.push(...losslessViolations(item, `${at}.${key}`));
      }
    }
  }
  return bad;
}

test('toLosslessJson：去掉 undefined 属性、非有限数字转 null、跳过函数/循环引用', () => {
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const out = toLosslessJson({
    keep: 'x',
    drop: undefined,
    nested: { n: NaN, inf: Infinity, undef: undefined, arr: [undefined, 1, () => {}] },
    fn: () => {},
    cyclic,
  });
  assert.deepEqual(losslessViolations(out), []);
  assert.deepEqual(out.nested, { n: null, inf: null, arr: [null, 1, null] });
  assert.equal('drop' in out, false);
  assert.equal('fn' in out, false);
  assert.equal(out.cyclic.self, null);
  assert.doesNotThrow(() => JSON.stringify(out));
});

test('session-dee462f0 回归：statusOf(sid) 带 undefined 字段时，review_gate_status 输出仍是无损 JSON', async () => {
  clearGateState();
  applyConfig({ gate: true, steer: false, behaviorRules: true });
  const agent = {
    id: 'lossless-session',
    session: { header: { cwd: '/tmp/work', delegationDepth: 0 } },
    steer: () => {},
  };
  // 没有 snapshotEvents → eventsOf 不可得，sessionTree 会留下 root: undefined（正是实机报错来源）
  await handleTurnStopping({ agent, turn: 1 }, { liveCwd: () => '/tmp/work' });
  const raw = statusOf('lossless-session');
  assert.ok(losslessViolations(raw).length > 0, '前置：原始 status 必须真的含 undefined 字段');
  assert.equal(raw.tree.root, undefined);

  const registered = [];
  const ctx = {
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => (typeof d === 'function' ? d() : undefined); },
    tools: { register: (tool) => { registered.push(tool); return () => {}; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { gate: true, steer: false, behaviorRules: true });
  const statusTool = registered.find((t) => t.name === 'review_gate_status');
  assert.ok(statusTool, '必须注册 review_gate_status');
  const output = await statusTool.execute({ agentId: 'lossless-session' });
  assert.deepEqual(losslessViolations(output), [], '工具输出必须是 PTC 可接受的无损 JSON');
  assert.equal(output.policies.behaviorRules, true, 'behaviorRules 开关必须可观测');
  assert.equal(output.policies.dshConventions, true, 'dshConventions 开关必须可观测');
  assert.equal(output.tree.root, undefined, 'undefined 属性应被清洗掉');
  assert.equal('root' in output.tree, false);
});

test('toLosslessJson 导出被 index.js 实际使用（源码级防回退）', () => {
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(src, /return toLosslessJson\(\{/);
});
