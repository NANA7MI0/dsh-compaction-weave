// 压缩档位（tier）：light=深压 8% / standard=标准 16% / heavy=浅压 24%（同 dsh-context-pilot 的档位语义）。
// 作用是会话级覆盖 retainRatio（近端保留预算比例）。
export const COMPACT_TIER_RATIOS = Object.freeze({ light: 0.08, standard: 0.16, heavy: 0.24 });
export const COMPACT_TIERS = Object.freeze(['light', 'standard', 'heavy']);
const TIER_ALIASES = new Map([
  ['light', 'light'], ['standard', 'standard'], ['heavy', 'heavy'],
  ['深压', 'light'], ['标准', 'standard'], ['浅压', 'heavy'],
]);
/** 规范化档位名：未提供（undefined/null/''）→ null；非法值 → undefined；用法见调用方。 */
export function normalizeCompactTier(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim();
  if (!key) return null;
  return TIER_ALIASES.get(key) ?? TIER_ALIASES.get(key.toLowerCase()) ?? undefined;
}
