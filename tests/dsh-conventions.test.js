import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../lib/index.js';
import { applyConfig } from '../lib/config.js';
import { DSH_CONVENTIONS_PROMPT } from '../lib/dsh-conventions.js';

function makeCtx() {
  const sections = [];
  const ctx = {
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => (typeof d === 'function' ? d() : undefined); },
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    inject(deps, cb) {
      if (!deps.includes('systemPrompt')) return;
      cb({ systemPrompt: { section(opts) { sections.push(opts); return () => {}; } } });
    },
  };
  return { ctx, sections };
}

test('注入 dsh-conventions 系统段：order 50，位于 behavior-rules(40) 与 review-first(72) 之间', () => {
  applyConfig({ gate: true, behaviorRules: true, dshConventions: true });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true, behaviorRules: true, dshConventions: true });
  const sec = sections.find((s) => s.name === 'review-gate:dsh-conventions');
  assert.ok(sec, '必须注册 review-gate:dsh-conventions 分节');
  assert.equal(sec.order, 50);
  assert.equal(sec.interpolate, false);
  assert.equal(typeof sec.text, 'function');
  assert.ok(sec.text().length > 1500, '应包含 §2/§3 稳定部分');
});

test('dsh-conventions 文本覆盖 §2/§3 稳定约定，且不包含项目/环境特有内容', () => {
  const text = DSH_CONVENTIONS_PROMPT;
  // §2 稳定部分
  assert.match(text, /每条 ≤2000 字/);
  assert.match(text, /禁止贴源码、CSS、HTML 或带引号代码/);
  assert.match(text, /expert_brief/);
  assert.match(text, /CWD_MISMATCH/);
  assert.match(text, /任务书要点/);
  assert.match(text, /收结果/);
  assert.match(text, /同一交付物 review ≤2 轮/);
  assert.match(text, /模型档位/);
  assert.match(text, /reasoning_effort/);
  // §3 稳定部分
  assert.match(text, /声称完成前必须有真实验证/);
  assert.match(text, /ledger_open/);
  assert.match(text, /阶段② 实现交代/);
  assert.match(text, /每道闸门要能红一次/);
  assert.match(text, /handoff\.mjs/);
  // 项目/环境相关留在 AGENTS.md，不进入系统段
  assert.doesNotMatch(text, /spms-verify|hs-config-validate|s360-lint/);
  assert.doesNotMatch(text, /常用对号入座/);
  assert.doesNotMatch(text, /检查s360发布日志/);
});

test('dshConventions=false 时注入空文本（不打扰）', () => {
  applyConfig({ gate: true, dshConventions: false });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true, dshConventions: false });
  const sec = sections.find((s) => s.name === 'review-gate:dsh-conventions');
  assert.ok(sec, '关闭时仍注册分节');
  assert.equal(sec.text(), '', 'dshConventions=false 时不该往系统提示里塞内容');
});
