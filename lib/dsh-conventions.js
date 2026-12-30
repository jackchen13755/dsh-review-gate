import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 跨项目稳定的 dsh 工具与验收约定（原全局 AGENTS.md §2/§3 的稳定部分），作为系统提示词分节注入。 */
export const DSH_CONVENTIONS_PROMPT = fs
  .readFileSync(fileURLToPath(new URL('./dsh-conventions.md', import.meta.url)), 'utf8')
  .trim();
