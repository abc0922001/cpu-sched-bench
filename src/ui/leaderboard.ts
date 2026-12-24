import type { LeaderboardEntry } from '../sim/types';

export const LEADERBOARD_STORAGE_KEY = 'cpu-sched-bench:leaderboard:v1';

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

export function isValidLeaderboardEntry(val: unknown): val is LeaderboardEntry {
  if (!val || typeof val !== 'object') return false;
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
    if (typeof o[k] !== 'string' || o[k].length === 0) return false;
  }
  const reqNum = [
    'coolingStrength',
    'avgFluency',
    'avgThermal',
    'avgEfficiency',
    'avgSpeed',
    'dampingMultiplier',
    'totalScore',
  ];
  for (const k of reqNum) {
    if (typeof o[k] !== 'number' || !Number.isFinite(o[k])) return false;
  }
  if (typeof o.isOfficialEligible !== 'boolean') return false;
  if (o.deltaVsBaseline !== null && (typeof o.deltaVsBaseline !== 'number' || !Number.isFinite(o.deltaVsBaseline))) {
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
  return valid.sort((a, b) => b.totalScore - a.totalScore);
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
