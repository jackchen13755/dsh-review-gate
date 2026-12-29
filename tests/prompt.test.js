import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../lib/index.js';
import { applyConfig } from '../lib/config.js';

/**
 * 系统提示注入：让 agent 一开始就知道要优先取证，
 * 而不是干完活被拦下再补一轮（那一轮是白费）。
 */

function makeCtx({ withSystemPrompt = true } = {}) {
  const sections = [];
  const injections = [];
  const ctx = {
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => (typeof d === 'function' ? d() : undefined); },
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    // cordis 的可选依赖写法：ctx.inject(deps, cb)
    inject(deps, cb) {
      injections.push(deps);
      if (!withSystemPrompt || !deps.includes('systemPrompt')) return;
      cb({
        systemPrompt: {
          section(opts) { sections.push(opts); return () => {}; },
        },
      });
    },
  };
  return { ctx, sections, injections };
}

test('必须通过 ctx.inject 注册 systemPrompt（可选依赖，不能因为它缺失就整个插件不加载）', () => {
  applyConfig({ gate: true });
  const { ctx, injections } = makeCtx();
  apply(ctx, { gate: true });
  assert.ok(
    injections.some((d) => Array.isArray(d) && d.includes('systemPrompt')),
    '没有注册 systemPrompt 注入，agent 就不会提前知道要优先取证',
  );
});

test('拿不到 systemPrompt 时插件仍能正常 apply（不抛、不中断）', () => {
  applyConfig({ gate: true });
  const { ctx } = makeCtx({ withSystemPrompt: false });
  assert.doesNotThrow(() => apply(ctx, { gate: true }));
});

test('注入一个 review-first 分节，且位置在工具指引之前', () => {
  applyConfig({ gate: true });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true });

  const sec = sections.find((s) => s.name === 'review-gate:review-first');
  assert.ok(sec, '必须注入 review-first 分节');
  assert.equal(typeof sec.order, 'number');
  assert.ok(sec.order < 100, `order=${sec.order} 应在工具指引（100+）之前被读到`);
  assert.equal(typeof sec.text, 'function', 'text 应为函数，便于按配置动态返回');
});

// 契约（2026-12-29 校正）：第三方 @michengai/dsh-code-review 已卸载，但自研 fork
// 重新注册了 `dsh_code_review` 工具与 `/review` 命令（工具面里确实存在）。
// 门禁证据仍只认「主会话召唤代码审查工程师」；提示词必须说明这两个入口存在但不计入证据，
// 并且写清「子 Agent 调了也不算」——不能再说「已卸载」制造矛盾。
test('提示词必须说明唯一计入证据的入口（召唤审查工程师），并说明 dsh_code_review / /review 存在但不算证据', () => {
  applyConfig({ gate: true });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true });
  const text = sections.find((s) => s.name === 'review-gate:review-first').text();

  assert.match(text, /summon_expert/, '必须写明唯一入口是召唤专家');
  assert.match(text, /代码审查工程师/, '必须指名是「代码审查工程师」（叫别的专家不算评审）');
  assert.match(text, /summon_expert\("代码审查工程师"/, '要给出可复制的调用形态，而不是只说「去评审」');
  assert.match(text, /不会再把回合推回|不会.*推回/, '必须说明不再推回，否则模型会做无用的自救');
  assert.match(text, /dsh_code_review/, '工具面里仍有 dsh_code_review：提示词不能再说它已卸载/不存在');
  assert.match(text, /dsh_code_review[\s\S]{0,120}(不算|不计入)/, '必须说明 dsh_code_review 不计入门禁证据');
  assert.match(text, /\/review/, '斜杠命令 /review 仍在工具/命令面里：提示词要提到它');
  assert.match(text, /\/review[\s\S]{0,120}(不算|不计入)/, '必须说明 /review 不计入门禁证据');
  assert.match(text, /子 Agent[\s\S]{0,40}(不算|不要调用|拿不到|一律)/, '必须讲清子 Agent 的评审不算证据（否则它会以为已经评审过）');
  assert.match(text, /不要只提醒用户/, '收尾时该自己取证，不能把取证推给用户');
  assert.doesNotMatch(text, /review_brief/, '自有取证工具已删，不能再出现在提示词里');
  assert.match(text, /lens/, '结构性改动要提 lens');
  assert.match(text, /impact.*circular.*metrics/, 'lens 要具体到三个动作');
  assert.match(text, /package\.json/, '要举出配置类文件的具体例子');
  assert.match(text, /新增或删除代码文件/, '要讲清 structural 的判据');
  assert.match(text, /边界输入/, '要提醒逐条回答什么');
  assert.match(text, /未评审/, '拿不到证据时要如实说，不能装作审过');
});

// R16/R17/R18（2026-11-11）：三条工作流约定写进同一段系统提示——
// 大需求先拆、拆完并行起子 agent、复审只看修复落点。
// 钉在这里的原因：它们是行为约定，门禁不为它们记账；删掉不会有别的用例变红。
test('提示词必须讲清大需求先拆、并行子 agent、复审只覆盖修复落点', () => {
  applyConfig({ gate: true });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true });
  const text = sections.find((s) => s.name === 'review-gate:review-first').text();

  // R17：先试着拆成彼此独立的子任务，拆不动才自己顺序做
  assert.match(text, /大需求/, '要讲清这是「大需求」的处理方式，不能只写成通用建议');
  assert.match(text, /彼此独立的子任务/, '拆的目标是「彼此独立」的子任务');
  assert.match(text, /拆不动[\s\S]{0,40}(顺序做|串行)/, '拆不动（强依赖/必须串行）才自己顺序做');

  // R18：同一条消息里并行启动，且写作用域互不重叠
  assert.match(text, /同一条消息里并行启动/, '必须要求同一条消息里并行启，否则模型会一个个排队等');
  assert.match(text, /subagent/, '要点名具体工具，不能只说「并行」');
  assert.match(text, /写作用域[\s\S]{0,30}互不重叠/, '不说明作用域，并行的子 agent 会互相覆盖文件');
  assert.match(text, /互相覆盖/, '要写清重叠的后果，否则约束不成立');

  // R16：复审窄化，范围由 review_gate_status 的 reviewScope 给出
  assert.match(text, /复审[\s\S]{0,40}(文件\/行|修复)[\s\S]{0,20}/, '改完只需复审修复涉及的文件/行');
  assert.match(text, /不要全量重审/, '必须明说不要全量重审');
  assert.match(text, /reviewScope/, '窄范围来自 review_gate_status 的 reviewScope，要写出字段名');
});

// 2026-11-11 真实事故：用户说「这个不用评审，只用主agent review下」，主 agent 把
// **实现**也全在自己身上做完（3 文件 8 次编辑，一次子 agent 都没开）——
// 因为它把「评审入口归主会话」读成了「干活也只能主会话」。这里钉住界分这两件事的那一句。
test('提示词必须界分「评审归主会话」与「干活归谁」：限评审不限制拆分', () => {
  applyConfig({ gate: true });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: true });
  const text = sections.find((s) => s.name === 'review-gate:review-first').text();

  // ① 两件事必须被显式分开说，而不是只靠读者自己领会
  assert.match(
    text,
    /评审归主会话[\s\S]{0,20}不等于[\s\S]{0,20}干活/,
    '必须显式写「评审归主会话」不等于「干活也只能主会话做」；不写，模型会把两件事读成一件',
  );
  assert.match(
    text,
    /不用评审[\s\S]{0,160}(只限制|仅限制)[\s\S]{0,40}评审/,
    '用户说「不用评审／只用主 agent review 一下」时，必须写明它只限制评审发起方，不能顺带限制实现',
  );
  assert.match(
    text,
    /(不限制干活|实现照拆)/,
    '必须把「干活不受限」写出来：该拆的实现照拆、该并行照并行',
  );

  // ② 用户明确要求时以用户为准（这是唯一「全部自己干」的合法情形）
  assert.match(
    text,
    /明确[\s\S]{0,30}(整件事都在主会话|不要开子 Agent)/,
    '必须给出「全部自己干」的唯一触发条件：用户明确说整件事都在主会话做／不要开子 Agent',
  );
  assert.match(
    text,
    /用户明确要求优先|以用户为准/,
    '用户明确要求要压过拆分惯例，必须写明「以用户为准」',
  );

  // ③ 判据一句话，且明确否定「不用评审 = 也不能拆」这种误读
  assert.match(
    text,
    /限评审[\s\S]{0,20}不影响[\s\S]{0,20}拆分/,
    '判据必须落到可执行的句子：限评审不影响拆分（限干活才不派单）',
  );
  assert.doesNotMatch(
    text,
    /不用评审[\s\S]{0,40}(不能拆|也不能拆|不能并行)/,
    '不得把「不用评审」写成「不能拆／不能并行」——正是这条误读导致了整件事留在主会话的事故',
  );
});

test('门禁关闭时注入空文本（不打扰）', () => {
  applyConfig({ gate: false });
  const { ctx, sections } = makeCtx();
  apply(ctx, { gate: false });
  const sec = sections.find((s) => s.name === 'review-gate:review-first');
  assert.ok(sec, '仍应注册分节');
  assert.equal(sec.text(), '', 'gate=false 时不该往系统提示里塞内容');
});
