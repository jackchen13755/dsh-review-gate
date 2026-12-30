import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../lib/index.js';
import { applyConfig } from '../lib/config.js';
import { BEHAVIOR_RULES_PROMPT } from '../lib/behavior-rules.js';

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

test('注入行为准则系统段：order 40，在 lens(10) 之后、review-first(72) 与工具指引之前', () => {
  applyConfig({ gate: true, behaviorRules: true });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true, behaviorRules: true });
  const sec = sections.find((s) => s.name === 'review-gate:behavior-rules');
  assert.ok(sec, '必须注册 review-gate:behavior-rules 分节');
  assert.equal(sec.order, 40);
  assert.equal(sec.interpolate, false);
  assert.equal(typeof sec.text, 'function');
  assert.ok(sec.text().length > 2000, '应包含完整的通用行为准则');
});

test('行为准则文本覆盖 §0 与 §1 的核心规则（对齐目标/该问就问/防打转/谨慎执行/语气/命令效率）', () => {
  const text = BEHAVIOR_RULES_PROMPT;
  assert.match(text, /一句话核心目的/);
  assert.match(text, /该问就问/);
  assert.match(text, /ask_user_question/);
  assert.match(text, /防打转/);
  assert.match(text, /wait_agent[\s\S]{0,80}timedOut/);
  assert.match(text, /不跑偏/);
  assert.match(text, /按规则精神而非字面执行/);
  assert.match(text, /注释默认不写/);
  assert.match(text, /第一次工具调用前用一句话说明要做什么/);
  assert.match(text, /run_in_background: true/);
  assert.match(text, /mem_search/);
  assert.match(text, /用户当轮要求 > 项目/, '优先级必须写明');
  assert.doesNotMatch(text, /本文件/, '不得引用已不存在的 AGENTS.md「本文件」措辞');
  assert.doesNotMatch(text, /（§2）/, '不得保留指向 AGENTS.md 旧编号的交叉引用');
});

test('behaviorRules=false 时注入空文本（不打扰）', () => {
  applyConfig({ gate: true, behaviorRules: false });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true, behaviorRules: false });
  const sec = sections.find((s) => s.name === 'review-gate:behavior-rules');
  assert.ok(sec, '关闭时仍注册分节');
  assert.equal(sec.text(), '', 'behaviorRules=false 时不该往系统提示里塞内容');
});
