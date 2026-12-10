/**
 * 「这次评审审的是哪棵树」的判据层。
 *
 * 为什么需要它（2026-12-10 用户报障）：codereview 子 Agent 在 worktree 场景里反复看错分支，
 * 导致同一个交付物被无限 review。根因是评审证据只看「有没有让代码审查工程师看过」，
 * 不看「它看的是不是当前这棵树」——会话切过目录（worktree / working_directory）之后，
 * header.cwd 仍是创建时的旧目录，专家任务书里若没写死 workdir，专家就按旧树取证。
 *
 * 本层只做一件事：把「实时目录 / 它的 git toplevel」与「本回合那次召唤的参数文本」对齐。
 *
 * 三条纪律：
 *  1. 只在 `stale === true` 时启用。stale 未知（拿不到实时目录）时按 false 处理，
 *     不能因为「不知道」就把正常会话判成审错树——那是误拦，比漏拦更难查。
 *  2. **拿不到参数文本 = 降级为「只提示不拦」**（`degraded: true`）。这是一条**防御分支**：
 *     正常路径下「认人」（lib/review-expert.js）本身就要读 arguments，所以能走到这里的
 *     只剩「expert 读得出来、但参数无法序列化成文本」的少数形状（循环引用 / 宿主塞了
 *     不可序列化的对象）。这时既无法证明也无法证伪，把它当成「审错树」会拦死一个可能
 *     完全正确的会话，所以只把事实暴露给上层，由上层在提示里说清「路径校验本轮不可用」，
 *     绝不假装拦住了。
 *  3. 路径按**子串 + 路径边界**匹配，不解析参数结构：任务书是一段自然语言，
 *     路径可能写在 `workdir=/x/y`、`工作目录：/x/y`、`cd /x/y` 里，也可能是 JSON 里的一项。
 *     纯子串会把 `/x/w/repo` 里的 `/w/repo` 也算命中（错树被当成对树），所以要求匹配点
 *     两侧不是路径字符。已知局限：JSON 转义过的反斜杠路径（Windows）匹配不上——本仓库
 *     与报障场景都在 Unix 上，且 `JSON.stringify` 不转义 `/`，Unix 绝对路径在文本里是原样出现的。
 *
 * 纯函数：不读文件、不跑 git、不依赖宿主，便于喂边界输入单测（tests/review-tree.test.js）。
 */

/** 路径字符：出现在路径中间就不构成「路径边界」。 */
const PATH_CHAR = /[A-Za-z0-9._-]/;

/**
 * 路径归一化：去首尾空白、去掉**全部**尾斜杠。
 *
 * 去尾斜杠是必须的：/review 的调用方经常写成 `workdir=/x/y/`，而门禁手里的
 * live cwd 通常没有尾斜杠，不归一化就会把同一个目录判成两棵树。
 *
 * @returns {string|undefined} 空串 / 非字符串 → undefined（不知道，不是空路径）
 */
export function normalizeTreePath(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  let out = trimmed;
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/**
 * 本次评审可接受的「树」：实时目录、它的 git toplevel、以及门禁自己算出的评审根。
 *
 * 三个都要，缺一个就会出现「判据比提示更严」的自相矛盾：
 *  - cwd    —— live 目录（worktree 场景下它通常就是那棵树）；
 *  - root   —— `git rev-parse --show-toplevel`（主仓库里 live cwd 可能是 `<repo>/lib`，
 *              只认 cwd 会漏掉合法的 toplevel 写法）；
 *  - reviewRoot —— 门禁实际**取 diff 的那棵树**（`resolveReviewRoot` 的结果，见 lib/review-scope.js）。
 *              会话 cwd 不是仓库时它会回落到写入根/仓库根；这时专家按 reviewRoot 取证才是对的，
 *              判据只认 cwd 会把它判成「审错树」——那是误拦，比漏拦更难查。
 * 去重后按输入顺序返回（顺序稳定，便于断言）。
 *
 * @param {{ cwd?: unknown, root?: unknown, reviewRoot?: unknown }} input
 * @returns {string[]} 归一化后的目标路径（可能为空数组）
 */
export function treeTargetsOf(input) {
  const out = [];
  for (const value of [input?.cwd, input?.root, input?.reviewRoot]) {
    const normalized = normalizeTreePath(value);
    if (normalized !== undefined && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * 从一次 tool/call 里取「参数文本」。
 *
 * 只认两种形状：字符串（宿主给的 JSON 文本，原样当文本搜）与对象（转成 JSON 再搜）。
 * undefined / null / 数字 / 布尔 → undefined = **拿不到参数文本**（上层据此降级）。
 */
export function argumentsTextOf(call) {
  const raw = call !== null && typeof call === 'object' ? call.arguments : undefined;
  if (typeof raw === 'string') return raw.trim() === '' ? undefined : raw;
  if (raw !== null && typeof raw === 'object') {
    try {
      const text = JSON.stringify(raw);
      return typeof text === 'string' && text !== '' ? text : undefined;
    } catch {
      // 循环引用等：读不出文本 = 拿不到参数文本（降级），不是「不含」
      return undefined;
    }
  }
  return undefined;
}

/**
 * 文本里是否出现了这棵树（子串 + 两侧路径边界）。
 *
 * `/x/w/repo` 不算命中目标 `/w/repo`（前一个字符 `x` 是路径字符），
 * `workdir=/w/repo` / `"cwd": "/w/repo"` / `/w/repo/lib/a.js` 都算命中。
 */
export function mentionsTree(text, target) {
  const needle = normalizeTreePath(target);
  if (typeof text !== 'string' || text === '' || needle === undefined) return false;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : text[at - 1];
    const afterIndex = at + needle.length;
    const after = afterIndex >= text.length ? '' : text[afterIndex];
    if (!PATH_CHAR.test(before) && !PATH_CHAR.test(after)) return true;
    from = at + 1;
  }
}

/**
 * 判定「这次召唤能不能证明审的是当前这棵树」。
 *
 * @param {{ stale?: unknown, cwd?: unknown, root?: unknown, reviewRoot?: unknown, call?: any }} input
 * @returns {{
 *   required: boolean,   // 本轮是否要求证明树（= stale 且有可比较的目标）
 *   enforced: boolean,   // 是否真的**拦得住**（拿不到参数文本时 false = 降级只提示）
 *   degraded: boolean,   // 降级原因是否生效（只提示不拦）
 *   ok: boolean,         // 证据是否成立；未 required、或降级时都为 true（不因此拒绝）
 *   targets: string[],
 *   matched: string[],
 *   reason: 'not-stale'|'no-targets'|'no-arguments'|'matched'|'mismatch',
 * }}
 */
export function checkReviewTree(input) {
  const targets = treeTargetsOf(input);
  const base = { required: false, enforced: false, degraded: false, ok: true, targets, matched: [] };

  if (input?.stale !== true) return { ...base, reason: 'not-stale' };
  // stale 为真但没有可比对的路径（live cwd 与 toplevel 都拿不到）→ 无法要求，只能提示。
  if (targets.length === 0) return { ...base, required: true, degraded: true, reason: 'no-targets' };

  const text = argumentsTextOf(input?.call);
  if (text === undefined) {
    // 拿不到参数文本：**降级**。不许假装拦住了（那会让一个可能审对的会话永远出不去）。
    return { ...base, required: true, degraded: true, reason: 'no-arguments' };
  }

  const matched = targets.filter((target) => mentionsTree(text, target));
  if (matched.length > 0) return { ...base, required: true, enforced: true, ok: true, matched, reason: 'matched' };
  return { ...base, required: true, enforced: true, ok: false, matched: [], reason: 'mismatch' };
}

/** 降级原因 → 给人看的一句解释（进 status 与提示文本，不许沉默）。 */
export const TREE_CHECK_TEXT = Object.freeze({
  'not-stale': '会话没有中途切过目录，无需校验评审树',
  'no-targets': '拿不到实时目录与工作树根，无法校验评审树',
  'no-arguments': '拿不到本次召唤的参数文本，无法校验评审树',
  matched: '评审参数里出现了实时目录或它的工作树根',
  mismatch: '评审参数里没有出现实时目录或它的工作树根，无法证明审的是当前这棵树',
});
