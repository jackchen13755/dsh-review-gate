import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 通用行为准则（原全局 AGENTS.md §0/§1），作为系统提示词分节注入。 */
export const BEHAVIOR_RULES_PROMPT = fs
  .readFileSync(fileURLToPath(new URL('./behavior-rules.md', import.meta.url)), 'utf8')
  .trim();
