import type { LeaderboardEntry } from '../sim/types';

export const LEADERBOARD_STORAGE_KEY = 'cpu-sched-bench:leaderboard:v1';
export type LeaderboardFilter = 'official' | 'preview' | 'all';

const MAX_SHORT_STR_LEN = 128;

/**
 * 嚴格定義「正式榜」資格：須同時滿足 official_hidden、blind、50% 散熱、30s 標準時長與 isOfficialEligible。
 * dev 模式或 10s 煙霧評測一律歸類為預覽紀錄，不與正式榜混排。
 */
export function isStrictOfficialLeaderboardEntry(entry: LeaderboardEntry): boolean {
  return (
    entry.suiteType === 'official_hidden' &&
    entry.observationMode === 'blind' &&
    entry.coolingStrength === 50 &&
    entry.durationMs === 30000 &&
    entry.isOfficialEligible
  );
}

export function filterLeaderboardEntries(
  entries: readonly LeaderboardEntry[],
  filter: LeaderboardFilter,
): LeaderboardEntry[] {
  if (filter === 'official') {
    return entries
      .filter(isStrictOfficialLeaderboardEntry)
      .sort((a, b) => b.totalScore - a.totalScore);
  }
  if (filter === 'preview') {
    return entries
      .filter((e) => !isStrictOfficialLeaderboardEntry(e))
      .sort((a, b) => b.totalScore - a.totalScore);
  }
  // all 模式仍將正式榜排在最前，防止 10s 或 dev 高分蓋過正式成績
  return [...entries].sort((a, b) => {
    const ao = isStrictOfficialLeaderboardEntry(a) ? 0 : 1;
    const bo = isStrictOfficialLeaderboardEntry(b) ? 0 : 1;
    if (ao !== bo) return ao - bo;
    return b.totalScore - a.totalScore;
  });
}

export function loadLeaderboard(): LeaderboardEntry[] {
  try {
    const raw = localStorage.getItem(LEADERBOARD_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return validateLeaderboardArray(parsed);
  } catch {
    return [];
  }
}

export function saveLeaderboard(entries: readonly LeaderboardEntry[]): void {
  try {
    localStorage.setItem(LEADERBOARD_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // 忽略儲存配額限制
  }
}

function inRange(val: unknown, min: number, max: number): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max;
}

export function isValidLeaderboardEntry(val: unknown): val is LeaderboardEntry {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const o = val as Record<string, unknown>;
  const reqStr = [
    'id',
    'label',
    'socId',
    'socName',
    'schedulerId',
    'schedulerName',
    'suiteType',
    'seedSet',
    'observationMode',
    'simVersion',
    'promptVersion',
    'codeHash',
    'timestamp',
  ];
  for (const k of reqStr) {
    const v = o[k];
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > MAX_SHORT_STR_LEN) {
      return false;
    }
  }
  if (!Number.isFinite(Date.parse(o.timestamp as string))) return false;
  if (!inRange(o.coolingStrength, 0, 100)) return false;
  if (!inRange(o.durationMs, 1000, 300000)) return false;
  if (!inRange(o.avgFluency, 0, 35)) return false;
  if (!inRange(o.avgThermal, 0, 30)) return false;
  if (!inRange(o.avgEfficiency, 0, 20)) return false;
  if (!inRange(o.avgSpeed, 0, 15)) return false;
  if (!inRange(o.dampingMultiplier, 0, 1)) return false;
  if (!inRange(o.totalScore, 0, 100)) return false;
  if (typeof o.isOfficialEligible !== 'boolean') return false;
  if (o.deltaVsBaseline !== null && !inRange(o.deltaVsBaseline, -100, 100)) {
    return false;
  }
  if (o.suiteType !== 'dev' && o.suiteType !== 'official_hidden') return false;
  if (o.observationMode !== 'blind' && o.observationMode !== 'omniscient') return false;
  return true;
}

export function validateLeaderboardArray(raw: unknown): LeaderboardEntry[] {
  if (!Array.isArray(raw)) return [];
  const valid: LeaderboardEntry[] = [];
  for (const item of raw) {
    if (isValidLeaderboardEntry(item)) valid.push(item);
  }
  return filterLeaderboardEntries(valid, 'all');
}

export function exportLeaderboardJson(entries: readonly LeaderboardEntry[]): string {
  return JSON.stringify(
    {
      schema: 'cpu-sched-bench-leaderboard',
      version: 1,
      exportedAt: new Date().toISOString(),
      entries,
    },
    null,
    2,
  );
}

export function parseImportedLeaderboardJson(jsonText: string): {
  ok: boolean;
  entries: LeaderboardEntry[];
  rejectedCount: number;
  error?: string;
} {
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).entries)
        ? ((parsed as Record<string, unknown>).entries as unknown[])
        : null;
    if (!rawList) {
      return { ok: false, entries: [], rejectedCount: 0, error: 'JSON 格式錯誤：缺少 entries 陣列' };
    }
    const valid = validateLeaderboardArray(rawList);
    return {
      ok: true,
      entries: valid,
      rejectedCount: rawList.length - valid.length,
    };
  } catch (err) {
    return {
      ok: false,
      entries: [],
      rejectedCount: 0,
      error: err instanceof Error ? err.message : '無法解析 JSON',
    };
  }
}
