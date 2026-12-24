import type { SchedulerDecision, SchedulerObservation, SoCProfile } from '../sim/types';

export const SANDBOX_SECURITY_NOTE =
  '安全邊界聲明：本 Blob Web Worker 沙盒僅旨在防誤觸瀏覽器 API 汙染與強制終止同步無窮迴圈（worker.terminate() 不卡死主畫面），' +
  '並非瀏覽器級惡意代碼安全沙盒。若需執行完全不可信之第三方程式碼，正式部署須另行搭配跨來源 <iframe sandbox="allow-scripts"> 與嚴格 CSP。';

export const RECOMMENDED_DEPLOY_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'none';";

/**
 * 雙重邊界驗證與鉗制（Worker 端與 Host 端皆可重用）：
 * 清理非法 coreId、重複 taskId、NaN / 超限叢集頻率，並累計違規次數。
 */
export function sanitizeSchedulerDecision(
  raw: unknown,
  obs: SchedulerObservation,
): { decision: SchedulerDecision; violations: number } {
  let violations = 0;
  const validCoreIds = new Set(obs.cores.map((c) => c.coreId));
  const validTaskIds = new Set(obs.tasks.map((t) => t.id));
  const clusterMap = new Map(obs.clusters.map((cl) => [cl.id, cl]));

  const coreAssignments: Record<number, number | null> = {};
  for (const c of obs.cores) coreAssignments[c.coreId] = null;

  const clusterFreqMhz: Record<string, number> = {};
  for (const cl of obs.clusters) clusterFreqMhz[cl.id] = cl.currentFreqMhz;

  if (!raw || typeof raw !== 'object') {
    return { decision: { coreAssignments, clusterFreqMhz }, violations: 1 };
  }

  const obj = raw as Record<string, unknown>;
  const rawAssign = obj.coreAssignments;
  if (rawAssign && typeof rawAssign === 'object') {
    const claimed = new Set<number>();
    const entries = Object.entries(rawAssign as Record<string, unknown>).sort(
      (a, b) => Number(a[0]) - Number(b[0]),
    );
    for (const [k, v] of entries) {
      const coreId = Number(k);
      if (!Number.isInteger(coreId) || !validCoreIds.has(coreId)) {
        violations += 1;
        continue;
      }
      if (v === null || v === undefined) {
        coreAssignments[coreId] = null;
        continue;
      }
      if (
        typeof v !== 'number' ||
        !Number.isInteger(v) ||
        !validTaskIds.has(v) ||
        claimed.has(v)
      ) {
        violations += 1;
        coreAssignments[coreId] = null;
        continue;
      }
      claimed.add(v);
      coreAssignments[coreId] = v;
    }
  } else if (rawAssign !== undefined) {
    violations += 1;
  }

  const rawFreqs = obj.clusterFreqMhz;
  if (rawFreqs && typeof rawFreqs === 'object') {
    for (const [cid, v] of Object.entries(rawFreqs as Record<string, unknown>)) {
      const cl = clusterMap.get(cid);
      if (!cl) {
        violations += 1;
        continue;
      }
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        violations += 1;
        clusterFreqMhz[cid] = cl.currentFreqMhz;
        continue;
      }
      const minFreq = cl.oppsMhz[0]!;
      if (v < minFreq - 1e-6 || v > cl.maxAllowedFreqMhz + 1e-6) {
        violations += 1;
      }
      clusterFreqMhz[cid] = Math.max(minFreq, Math.min(cl.maxAllowedFreqMhz, v));
    }
  } else if (rawFreqs !== undefined) {
    violations += 1;
  }

  return { decision: { coreAssignments, clusterFreqMhz }, violations };
}

/**
 * 產生隔離 Blob Worker 執行殼層腳本。
 * - 遮蔽 fetch / XMLHttpRequest / WebSocket / importScripts / indexedDB / caches / BroadcastChannel / navigator。
 * - 直接於閉包內載入使用者程式碼（免去 new Function / 'unsafe-eval'，更相容嚴格 CSP script-src 'self'）。
 * - 預期使用者程式碼定義 `decide(obs)`（可選定義 `reset(soc)`）。
 */
export function buildSandboxWorkerScript(userCode: string): string {
  return `
"use strict";
// 遮蔽外部網路與儲存 API（防誤觸 API 汙染；非瀏覽器級惡意代碼沙盒）
const __blocked = () => { throw new Error("Sandbox blocked external API access"); };
for (const api of [
  "fetch", "XMLHttpRequest", "WebSocket", "EventSource",
  "importScripts", "indexedDB", "caches", "BroadcastChannel", "navigator"
]) {
  try {
    Object.defineProperty(self, api, {
      get() { return __blocked; },
      configurable: false,
      enumerable: false,
    });
  } catch (_) {
    try { self[api] = undefined; } catch (__) {}
  }
}

let __userReset = null;
let __userDecide = null;

function __sanitize(raw, obs) {
  let violations = 0;
  const validCoreIds = new Set(obs.cores.map(c => c.coreId));
  const validTaskIds = new Set(obs.tasks.map(t => t.id));
  const clusterMap = new Map(obs.clusters.map(cl => [cl.id, cl]));
  const coreAssignments = {};
  for (const c of obs.cores) coreAssignments[c.coreId] = null;
  const clusterFreqMhz = {};
  for (const cl of obs.clusters) clusterFreqMhz[cl.id] = cl.currentFreqMhz;

  if (!raw || typeof raw !== "object") {
    return { decision: { coreAssignments, clusterFreqMhz }, violations: 1 };
  }
  if (raw.coreAssignments && typeof raw.coreAssignments === "object") {
    const claimed = new Set();
    const entries = Object.entries(raw.coreAssignments).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [k, v] of entries) {
      const cid = Number(k);
      if (!Number.isInteger(cid) || !validCoreIds.has(cid)) { violations++; continue; }
      if (v === null || v === undefined) { coreAssignments[cid] = null; continue; }
      if (typeof v !== "number" || !Number.isInteger(v) || !validTaskIds.has(v) || claimed.has(v)) {
        violations++;
        coreAssignments[cid] = null;
        continue;
      }
      claimed.add(v);
      coreAssignments[cid] = v;
    }
  } else if (raw.coreAssignments !== undefined) { violations++; }

  if (raw.clusterFreqMhz && typeof raw.clusterFreqMhz === "object") {
    for (const [cid, v] of Object.entries(raw.clusterFreqMhz)) {
      const cl = clusterMap.get(cid);
      if (!cl) { violations++; continue; }
      if (typeof v !== "number" || !Number.isFinite(v)) { violations++; clusterFreqMhz[cid] = cl.currentFreqMhz; continue; }
      const minF = cl.oppsMhz[0];
      if (v < minF - 1e-6 || v > cl.maxAllowedFreqMhz + 1e-6) violations++;
      clusterFreqMhz[cid] = Math.max(minF, Math.min(cl.maxAllowedFreqMhz, v));
    }
  } else if (raw.clusterFreqMhz !== undefined) { violations++; }

  return { decision: { coreAssignments, clusterFreqMhz }, violations };
}

function __loadUserHooks() {
  "use strict";
  // --- USER SCHEDULER START ---
${userCode}
  // --- USER SCHEDULER END ---
  return {
    reset: typeof reset === "function" ? reset : null,
    decide: typeof decide === "function" ? decide : null,
  };
}

self.onmessage = (event) => {
  const msg = event.data;
  try {
    if (msg.type === "INIT") {
      const hooks = __loadUserHooks();
      if (!hooks || typeof hooks.decide !== "function") {
        self.postMessage({ type: "INIT_ERROR", error: "必須定義函式 decide(obs)" });
        return;
      }
      __userReset = hooks.reset;
      __userDecide = hooks.decide;
      if (__userReset && msg.soc) {
        __userReset(msg.soc);
      }
      self.postMessage({ type: "READY" });
    } else if (msg.type === "RUN_ONE") {
      if (!__userDecide) {
        self.postMessage({ type: "RUNTIME_ERROR", error: "沙盒尚未初始化", tickMs: -1 });
        return;
      }
      const obs = msg.observation;
      try {
        const raw = __userDecide(obs);
        const { decision, violations } = __sanitize(raw, obs);
        self.postMessage({ type: "DECISION", batchId: msg.batchId, decision, violations });
      } catch (err) {
        self.postMessage({
          type: "RUNTIME_ERROR",
          error: err instanceof Error ? err.message : String(err),
          tickMs: obs.timeMs,
        });
      }
    } else if (msg.type === "RUN_BATCH") {
      if (!__userDecide) {
        self.postMessage({ type: "RUNTIME_ERROR", error: "沙盒尚未初始化", tickMs: -1 });
        return;
      }
      const decisions = [];
      let totalViolations = 0;
      for (let i = 0; i < msg.observations.length; i++) {
        const obs = msg.observations[i];
        try {
          const raw = __userDecide(obs);
          const { decision, violations } = __sanitize(raw, obs);
          totalViolations += violations;
          decisions.push(decision);
        } catch (err) {
          self.postMessage({
            type: "RUNTIME_ERROR",
            error: err instanceof Error ? err.message : String(err),
            tickMs: obs.timeMs,
          });
          return;
        }
      }
      self.postMessage({ type: "DECISIONS", batchId: msg.batchId, decisions, violations: totalViolations });
    }
  } catch (err) {
    self.postMessage({
      type: "INIT_ERROR",
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
`;
}

/** 計算正規化程式碼 SHA-256 雜湊（Web Crypto API，支援 Node 與現代瀏覽器） */
export async function computeCodeHashSha256(code: string): Promise<string> {
  const normalized = code.replace(/\r\n/g, '\n').trim();
  const encoded = new TextEncoder().encode(normalized);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex.slice(0, 16);
}

export function createPlaceholderSoCForSandbox(soc: SoCProfile): SoCProfile {
  return structuredClone(soc);
}
