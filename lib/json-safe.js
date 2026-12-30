/**
 * 把值转成「无损 JSON」（PTC 工具返回值的硬要求）：去掉 undefined 属性、
 * 数组里的 undefined / 函数 / symbol 变为 null、非有限数字变为 null、跳过循环引用。
 *
 * 背景：review_gate_status 曾因 statusOf() 里的 sessionTree 含 `root: undefined`
 * 被 PTC 判为 "value is not lossless JSON"，整次调用抛错（session-dee462f0）。
 */
export function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => toLosslessJson(item, seen));
  } else {
    out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      out[key] = toLosslessJson(item, seen);
    }
  }
  seen.delete(value);
  return out;
}
