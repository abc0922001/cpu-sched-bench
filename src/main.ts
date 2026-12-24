// 僅匯入必要拉丁文與字重子集以控制打包體積
import '@fontsource-variable/google-sans-flex/wght.css';
import '@fontsource-variable/stix-two-text/wght.css';
import '@fontsource/intel-one-mono/latin-400.css';
import '@fontsource/intel-one-mono/latin-500.css';

import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/components.css';

import promptRawMarkdown from '../docs/LLM_SCHEDULER_PROMPT.md?raw';
import { ALL_SCHEDULERS, getSchedulerById } from './schedulers/index';
import { CROSS_SOC_COMPARISON_NOTE, type CrossSoCScoreComparison } from './scoring/comparator';
import { computeCrossScenarioAggregate } from './scoring/formula';
import {
  PROMPT_VERSION,
  SIM_VERSION,
  type BenchmarkRunSummary,
  type FrameRecord,
  type LeaderboardEntry,
  type ObservationMode,
  type SimTickTelemetry,
  type SuiteType,
  type WorkloadTier,
} from './sim/types';
import { ALL_SOCS, getSoCById } from './socs/registry';
import {
  DEFAULT_SANDBOX_SAMPLE_CODE,
  buildFilledPromptText,
  renderAbRaceTableBody,
  renderCrossSoCTableBody,
  renderLeaderboardTableBody,
} from './ui/arena-phase2';
import { drawCoreMatrixChart } from './ui/canvas-core-matrix';
import { drawEcgChart } from './ui/canvas-ecg';
import { drawParetoChart, type ParetoPoint, type ParetoYMetric } from './ui/canvas-pareto';
import { drawThermalPowerChart, type ThermalPowerPoint } from './ui/canvas-thermal-power';
import { renderSoCDetailContent } from './ui/dialogs';
import {
  exportLeaderboardJson,
  filterLeaderboardEntries,
  isStrictOfficialLeaderboardEntry,
  loadLeaderboard,
  parseImportedLeaderboardJson,
  saveLeaderboard,
  type LeaderboardFilter,
} from './ui/leaderboard';
import { renderScoreTableBody } from './ui/score-panel';
import {
  OFFICIAL_HIDDEN_SEEDS,
  PUBLIC_DEV_SEEDS,
  WORKLOAD_TIERS,
} from './workloads/suites';
import { RECOMMENDED_DEPLOY_CSP, SANDBOX_SECURITY_NOTE } from './workers/sandbox-bootstrap';
import { runSandboxSuiteEvaluation, type SandboxEvalResult } from './workers/sandbox-runner';
import type { WorkerInboundMessage, WorkerOutboundMessage } from './workers/sim.worker';

const THEME_STORAGE_KEY = 'cpu-sched-bench:color-scheme';

/** 依特徵偵測動態載入 Newly/Limited Available API polyfill */
async function loadConditionalPolyfills(): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    tasks.push(import('invokers-polyfill'));
  }
  if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
    tasks.push(import('@oddbird/popover-polyfill'));
  }
  if (!('switch' in HTMLInputElement.prototype)) {
    tasks.push(import('input-switch-polyfill'));
  }
  await Promise.allSettled(tasks);

  // closedBy light-dismiss fallback (Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent, dialog: HTMLDialogElement): boolean => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }
}

function getStoredTheme(): 'light' | 'dark' | 'light dark' {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'dark' || raw === 'light dark' || raw === 'light') return raw;
  } catch {
    // 忽略儲存限制
  }
  return 'light';
}

function applyTheme(value: 'light' | 'dark' | 'light dark'): void {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute('content', value);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, value);
  } catch {
    // 忽略儲存限制
  }
}

interface AppState {
  socId: string;
  schedulerId: string;
  workloadTier: WorkloadTier;
  suiteType: SuiteType;
  seed: string;
  observationMode: ObservationMode;
  coolingStrength: number;
  speed: number;
  running: boolean;
  hasStarted: boolean;
  isOfficialEligible: boolean;
  latestTelemetry: SimTickTelemetry | null;
  frames: FrameRecord[];
  thermalHistory: ThermalPowerPoint[];
  lastSampledTimeMs: number;
  summaries: BenchmarkRunSummary[];
  progress: number;
  elapsedMs: number;
  durationMs: number;
  suiteRunning: boolean;
  abRunning: boolean;
  abSchedulerAId: string;
  abSchedulerBId: string;
  abSummariesA: BenchmarkRunSummary[];
  abSummariesB: BenchmarkRunSummary[];
  paretoRunning: boolean;
  paretoYMetric: ParetoYMetric;
  paretoPoints: ParetoPoint[];
  crossSocRunning: boolean;
  crossSocRows: CrossSoCScoreComparison[];
  promptTemplate: 'general' | 'single';
  leaderboard: LeaderboardEntry[];
  leaderboardFilter: LeaderboardFilter;
  lastSandboxResult: SandboxEvalResult | null;
}

const initialSoC = ALL_SOCS[0]!;
const state: AppState = {
  socId: initialSoC.id,
  schedulerId: initialSoC.defaultSchedulerId,
  workloadTier: 'heavy',
  suiteType: 'dev',
  seed: PUBLIC_DEV_SEEDS[0]!.id,
  observationMode: 'blind',
  coolingStrength: 50,
  speed: 4,
  running: false,
  hasStarted: false,
  isOfficialEligible: true,
  latestTelemetry: null,
  frames: [],
  thermalHistory: [],
  lastSampledTimeMs: -1,
  summaries: [],
  progress: 0,
  elapsedMs: 0,
  durationMs: 30000,
  suiteRunning: false,
  abRunning: false,
  abSchedulerAId: 'pixel-style',
  abSchedulerBId: 'balanced',
  abSummariesA: [],
  abSummariesB: [],
  paretoRunning: false,
  paretoYMetric: 'thermal',
  paretoPoints: [],
  crossSocRunning: false,
  crossSocRows: [],
  promptTemplate: 'general',
  leaderboard: loadLeaderboard(),
  leaderboardFilter: 'official',
  lastSandboxResult: null,
};

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Missing #app root element');
}

function escapeHtmlAttr(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const seedOptionsHtml = (suiteType: SuiteType): string => {
  if (suiteType === 'official_hidden') {
    return OFFICIAL_HIDDEN_SEEDS.map(
      (id, idx) => `<option value="${id}">隱藏組 #${idx + 1}（${id} · 含微擾）</option>`,
    ).join('');
  }
  return PUBLIC_DEV_SEEDS.map((s) => `<option value="${s.id}">${s.label}</option>`).join('');
};

const schedulerOptionsHtml = ALL_SCHEDULERS.map(
  (s) => `<option value="${s.id}">${s.name}</option>`,
).join('');

appRoot.innerHTML = `
  <div class="app-shell">
    <header class="site-header">
      <div class="brand-block">
        <div class="brand-row">
          <h1 id="arena-main-title" tabindex="-1">cpu-sched-bench</h1>
          <span class="brand-subtitle">Mobile CPU Scheduling Arena</span>
          <span id="eligibility-badge" class="badge badge-ok">● 正式評分就緒（Blind / 50%）</span>
        </div>
        <p class="brand-note">
          純 CPU 子系統調度競技場（8 顆多元架構代表 SoC · 7 組基準與風格近似調度器）。所有風格調度器均為概念近似，非原廠韌體實作。
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="btn" command="show-modal" commandfor="prompt-dialog">
          LLM 出題提示詞
        </button>
        <button type="button" class="btn btn-accent" command="show-modal" commandfor="sandbox-dialog">
          JS 沙盒評測
        </button>
        <button type="button" class="btn" command="show-modal" commandfor="soc-detail-dialog">
          晶片來源與參數
        </button>
        <button type="button" class="btn" command="toggle-popover" commandfor="theme-popover">
          外觀設定
        </button>
        <div id="theme-popover" popover>
          <h3>外觀主題</h3>
          <p class="panel-meta">預設為淺色暖紙；深色採低飽和暖炭灰。</p>
          <div class="theme-options" role="radiogroup" aria-label="主題選擇">
            <label class="theme-option">
              <input type="radio" name="theme-mode" value="light" />
              <span>淺色暖紙（預設）</span>
            </label>
            <label class="theme-option">
              <input type="radio" name="theme-mode" value="dark" />
              <span>低飽和暖炭灰（深色）</span>
            </label>
            <label class="theme-option">
              <input type="radio" name="theme-mode" value="light dark" />
              <span>跟隨系統偏好</span>
            </label>
          </div>
        </div>
      </div>
    </header>

    <main class="main-layout">
      <section class="panel" aria-label="模擬控制列">
        <div class="control-grid">
          <div class="field">
            <label for="soc-select">代表性 SoC（8 顆 · 自動帶入風格）</label>
            <select id="soc-select">
              ${ALL_SOCS.map((s) => `<option value="${s.id}">${s.name}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="scheduler-select">調度演算法（可手動覆寫）</label>
            <select id="scheduler-select">
              ${schedulerOptionsHtml}
            </select>
          </div>
          <div class="field">
            <label for="workload-select">負載等級（30s 標準時長）</label>
            <select id="workload-select">
              ${WORKLOAD_TIERS.map((w) => `<option value="${w.id}">${w.label}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="suite-select">評測套件</label>
            <select id="suite-select">
              <option value="dev">公開開發套件（Dev）</option>
              <option value="official_hidden">正式隱藏微擾（Official）</option>
            </select>
          </div>
          <div class="field">
            <label for="seed-select">隨機種子 Seed</label>
            <select id="seed-select">
              ${seedOptionsHtml('dev')}
            </select>
          </div>
          <div class="field">
            <label for="speed-select">播放倍速</label>
            <select id="speed-select">
              <option value="0.25">0.25×（慢動作觀察）</option>
              <option value="1">1×（即時 1:1）</option>
              <option value="4" selected>4×（標準加速）</option>
              <option value="16">16×（高速巡航）</option>
            </select>
          </div>
        </div>

        <div class="control-row-secondary">
          <label class="switch-field" for="blind-switch">
            <input id="blind-switch" type="checkbox" switch checked />
            <span>盲測模式（隱藏剩餘運算量）</span>
            <span id="official-lock-note" class="lock-pill"></span>
          </label>

          <div class="cooling-control">
            <label for="cooling-slider">即時散熱強度</label>
            <input
              id="cooling-slider"
              type="range"
              min="0"
              max="100"
              step="1"
              value="50"
              aria-describedby="cooling-hint"
            />
            <output id="cooling-output" class="cooling-output" for="cooling-slider">50%</output>
            <span id="cooling-hint" class="panel-meta">50% 標稱被動散熱（正式模式鎖定）</span>
          </div>

          <div class="btn-group">
            <button id="btn-start" type="button" class="btn btn-accent">開始模擬</button>
            <button id="btn-pause" type="button" class="btn" disabled>暫停</button>
            <button id="btn-reset" type="button" class="btn">重置</button>
            <button id="btn-suite" type="button" class="btn">執行四級基準跑分</button>
          </div>
        </div>

        <div id="scheduler-disclaimer" class="disclaimer-bar" aria-live="polite"></div>

        <div class="progress-strip">
          <span id="progress-label">0.0 / 30.0 s</span>
          <progress id="sim-progress" max="100" value="0"></progress>
          <span id="violation-label">違規 0</span>
        </div>
      </section>

      <section class="kpi-grid" aria-label="即時遙測摘要">
        <div class="metric-cell">
          <span class="metric-label">裸晶溫度 T_core</span>
          <span id="kpi-tcore" class="metric-value">25.0 °C</span>
          <span id="kpi-headroom" class="metric-sub">熱餘量 100%</span>
        </div>
        <div class="metric-cell">
          <span class="metric-label">均熱板 T_skin</span>
          <span id="kpi-tskin" class="metric-value">25.0 °C</span>
          <span id="kpi-cap" class="metric-sub">頻率上限 100%</span>
        </div>
        <div class="metric-cell">
          <span class="metric-label">即時總功耗</span>
          <span id="kpi-power" class="metric-value">0 mW</span>
          <span id="kpi-leak" class="metric-sub">漏電 0 mW</span>
        </div>
        <div class="metric-cell">
          <span class="metric-label">累計能耗</span>
          <span id="kpi-energy" class="metric-value">0.00 J</span>
          <span id="kpi-frames" class="metric-sub">完成幀 0</span>
        </div>
        <div class="metric-cell">
          <span class="metric-label">即時掉幀率</span>
          <span id="kpi-drop" class="metric-value">0.00%</span>
          <span id="kpi-status-tag" class="metric-sub">● OK</span>
        </div>
      </section>

      <div class="charts-grid">
        <section class="panel panel-container" aria-labelledby="ecg-title">
          <div class="panel-header">
            <h2 id="ecg-title">Frame Time 心電圖（120fps CPU 幀準備死線）</h2>
            <div class="chart-legend" aria-label="圖表圖例">
              <span class="legend-item"><span class="badge badge-ok">● OK</span> ≤ 8.33ms</span>
              <span class="legend-item"><span class="badge badge-drop">▲ DROP-1</span> 單斜紋 8.33–16.67ms</span>
              <span class="legend-item"><span class="badge badge-jank">◆ JANK</span> 交叉網紋 &gt; 16.67ms</span>
            </div>
          </div>
          <figure class="chart-figure">
            <div class="canvas-frame">
              <canvas id="canvas-ecg" aria-label="Frame Time 心電圖畫布"></canvas>
            </div>
            <figcaption id="ecg-caption" class="chart-figcaption">
              <span>顯示最近 120–240 幀 CPU 端 UI → RenderThread 準備耗時；柱體偏窄時仍於頂部繪製 ▲ / ◆ 幾何標記。</span>
              <span id="ecg-summary" class="mono">等待資料</span>
            </figcaption>
          </figure>
        </section>

        <div class="charts-subgrid">
          <section class="panel panel-container" aria-labelledby="core-title">
            <div class="panel-header">
              <h2 id="core-title">核心狀態矩陣</h2>
              <span id="core-meta" class="panel-meta">⇄ 代表跨核心遷移</span>
            </div>
            <figure class="chart-figure">
              <div class="canvas-frame">
                <canvas id="canvas-cores" aria-label="CPU 核心狀態矩陣畫布"></canvas>
              </div>
              <figcaption class="chart-figcaption">
                <span>各叢集即時共享時脈、熱降頻上限與執行中任務類型（UI● / RT◆ / INT / I/O / BG）。</span>
              </figcaption>
            </figure>
          </section>

          <section class="panel panel-container" aria-labelledby="thermal-title">
            <div class="panel-header">
              <h2 id="thermal-title">熱控與功耗雙曲線</h2>
              <div class="chart-legend">
                <span class="legend-item" style="color: var(--state-jank)">━ T_core</span>
                <span class="legend-item" style="color: var(--state-drop)">╍ T_skin</span>
                <span class="legend-item" style="color: var(--state-ok)">▤ P_total</span>
              </div>
            </div>
            <figure class="chart-figure">
              <div class="canvas-frame">
                <canvas id="canvas-thermal" aria-label="熱控與功耗雙曲線畫布"></canvas>
              </div>
              <figcaption class="chart-figcaption">
                <span>二階 RC 集總熱網路（隱式 Backward Euler）；C_skin 為局部均熱板／中框等效熱容。</span>
              </figcaption>
            </figure>
          </section>
        </div>
      </div>

      <section class="panel deferred-section panel-container" aria-labelledby="score-title">
        <div class="panel-header">
          <h2 id="score-title">基準跑分輸出（權重 35 / 30 / 20 / 15 = 100.0）</h2>
          <div class="btn-group">
            <button id="btn-save-score-lb" type="button" class="btn btn-sm" disabled>
              寫入排行榜
            </button>
            <span class="panel-meta">方案 A 正式採計；跨四級彙總套用流暢／溫控平滑阻尼</span>
          </div>
        </div>
        <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="score-table-caption">
          <table class="data-table">
            <caption id="score-table-caption">四級基準跑分明細（保留一位小數）</caption>
            <thead>
              <tr>
                <th scope="col">負載 (Seed)</th>
                <th scope="col" class="num-cell">總分</th>
                <th scope="col" class="num-cell">流暢 /35</th>
                <th scope="col" class="num-cell">溫控 /30</th>
                <th scope="col" class="num-cell">省電 /20</th>
                <th scope="col" class="num-cell">速度 /15</th>
                <th scope="col" class="num-cell">掉幀率</th>
                <th scope="col" class="num-cell">峰值 Core/Skin</th>
                <th scope="col" class="num-cell">降頻佔比</th>
                <th scope="col">正式資格</th>
              </tr>
            </thead>
            <tbody id="score-tbody">
              ${renderScoreTableBody([])}
            </tbody>
          </table>
        </div>
      </section>

      <div class="charts-subgrid deferred-section">
        <section class="panel panel-container" aria-labelledby="ab-title">
          <div class="panel-header">
            <h2 id="ab-title">A/B 同場競速</h2>
            <span class="panel-meta">同 SoC / 同負載套件 / 同 Seed 公平對決</span>
          </div>
          <div class="phase2-toolbar">
            <div class="field">
              <label for="ab-a-select">選手 A</label>
              <select id="ab-a-select">${schedulerOptionsHtml}</select>
            </div>
            <div class="field">
              <label for="ab-b-select">選手 B</label>
              <select id="ab-b-select">${schedulerOptionsHtml}</select>
            </div>
            <button id="btn-run-ab" type="button" class="btn btn-accent">啟動 A/B 四級競速</button>
          </div>
          <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="ab-table-caption">
            <table class="data-table">
              <caption id="ab-table-caption">A/B 四級負載差值對照表（隨目前 Seed 與套件設定）</caption>
              <thead>
                <tr>
                  <th scope="col">負載</th>
                  <th scope="col" class="num-cell">A 總分</th>
                  <th scope="col" class="num-cell">B 總分</th>
                  <th scope="col" class="num-cell">A−B</th>
                  <th scope="col" class="num-cell">流暢 A/B</th>
                  <th scope="col" class="num-cell">溫控 A/B</th>
                  <th scope="col" class="num-cell">掉幀 A/B</th>
                  <th scope="col">判定</th>
                </tr>
              </thead>
              <tbody id="ab-tbody">
                ${renderAbRaceTableBody([], [])}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel panel-container" aria-labelledby="pareto-title">
          <div class="panel-header">
            <h2 id="pareto-title">帕累托前緣散點圖（Pareto Frontier）</h2>
            <div class="btn-group">
              <label class="inline-field" for="pareto-y-select">
                <span class="panel-meta">Y 軸</span>
                <select id="pareto-y-select">
                  <option value="thermal">溫控分 Thermal (/30)</option>
                  <option value="efficiency">省電分 Efficiency (/20)</option>
                </select>
              </label>
              <button id="btn-run-pareto" type="button" class="btn btn-accent">計算帕累托前緣</button>
            </div>
          </div>
          <figure class="chart-figure">
            <div class="canvas-frame">
              <canvas id="canvas-pareto" aria-label="帕累托前緣散點圖畫布"></canvas>
            </div>
            <figcaption class="chart-figcaption">
              <span>虛線連結非支配解前緣；不同調度器採獨立幾何符號（●▲◆■+×⬟），自訂沙盒結果以 ★ 標示。</span>
              <span id="pareto-summary" class="mono">等待計算</span>
            </figcaption>
          </figure>
        </section>
      </div>

      <section class="panel deferred-section panel-container" aria-labelledby="cross-soc-title">
        <div class="panel-header">
          <h2 id="cross-soc-title">跨 8 顆 SoC 比較（硬體絕對分 vs. Δ vs. Balanced 基準）</h2>
          <button id="btn-run-cross-soc" type="button" class="btn">
            計算目前調度器跨 8 顆 SoC
          </button>
        </div>
        <p class="disclaimer-bar">${escapeHtmlAttr(CROSS_SOC_COMPARISON_NOTE)}</p>
        <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="cross-soc-caption">
          <table class="data-table">
            <caption id="cross-soc-caption">同一調度器於 8 顆代表性 SoC 的絕對表現與相對基準差</caption>
            <thead>
              <tr>
                <th scope="col">SoC</th>
                <th scope="col" class="num-cell">絕對總分</th>
                <th scope="col" class="num-cell">Balanced 基準</th>
                <th scope="col" class="num-cell">Δ vs. Baseline</th>
                <th scope="col" class="num-cell">流暢</th>
                <th scope="col" class="num-cell">溫控</th>
                <th scope="col" class="num-cell">省電</th>
                <th scope="col" class="num-cell">R_sa_nom</th>
                <th scope="col" class="num-cell">動態能耗倍率</th>
              </tr>
            </thead>
            <tbody id="cross-soc-tbody">
              ${renderCrossSoCTableBody([])}
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel deferred-section panel-container" aria-labelledby="leaderboard-title">
        <div class="panel-header">
          <h2 id="leaderboard-title">本機排行榜（localStorage · JSON 匯出／匯入）</h2>
          <div class="btn-group">
            <label class="inline-field" for="lb-filter-select">
              <span class="panel-meta">檢視分區</span>
              <select id="lb-filter-select">
                <option value="official" selected>僅正式榜（30s · official_hidden）</option>
                <option value="preview">僅開發／10s 預覽</option>
                <option value="all">全部（正式優先分區）</option>
              </select>
            </label>
            <button id="btn-lb-export" type="button" class="btn btn-sm">匯出 JSON</button>
            <label class="btn btn-sm" for="lb-import-input">匯入 JSON</label>
            <input id="lb-import-input" class="file-input-hidden" type="file" accept="application/json,.json" />
            <button id="btn-lb-clear" type="button" class="btn btn-sm">清空排行榜</button>
          </div>
        </div>
        <div id="lb-status" class="panel-meta" aria-live="polite">
          已儲存 ${state.leaderboard.length} 筆紀錄（預設僅顯示 30s official_hidden / Blind / 50% 正式榜）。
        </div>
        <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="leaderboard-caption">
          <table class="data-table">
            <caption id="leaderboard-caption">cpu-sched-bench 本機評測排行榜</caption>
            <thead>
              <tr>
                <th scope="col">名稱 / 策略</th>
                <th scope="col">SoC</th>
                <th scope="col" class="num-cell">總分</th>
                <th scope="col" class="num-cell">Δ 基準</th>
                <th scope="col" class="num-cell">流暢/溫控/省電/速度</th>
                <th scope="col">套件 / 視角 / 散熱 / 時長</th>
                <th scope="col">版本與雜湊</th>
                <th scope="col">資格</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody id="lb-tbody">
              ${renderLeaderboardTableBody(filterLeaderboardEntries(state.leaderboard, 'official'))}
            </tbody>
          </table>
        </div>
      </section>
    </main>

    <footer class="site-footer">
      <span>cpu-sched-bench · Phase 2 完整競技場（simVersion ${SIM_VERSION} · promptVersion ${PROMPT_VERSION}）</span>
      <span>純前端離線可執行 · 僅模擬 CPU 子系統</span>
    </footer>

    <dialog id="soc-detail-dialog" closedby="any" aria-labelledby="soc-dialog-title">
      <div class="dialog-head">
        <h1 id="soc-dialog-title" style="font-size: 1.25rem;">SoC 參數來源與信心等級</h1>
        <button type="button" class="btn" command="close" commandfor="soc-detail-dialog">關閉</button>
      </div>
      <div id="soc-dialog-body" class="dialog-body"></div>
      <div class="dialog-foot">
        <button type="button" class="btn btn-accent" command="close" commandfor="soc-detail-dialog">確認</button>
      </div>
    </dialog>

    <dialog id="prompt-dialog" class="dialog-wide" closedby="any" aria-labelledby="prompt-dialog-title">
      <div class="dialog-head">
        <h1 id="prompt-dialog-title" style="font-size: 1.25rem;">LLM 調度演算法出題提示詞（v${PROMPT_VERSION}）</h1>
        <button type="button" class="btn" command="close" commandfor="prompt-dialog">關閉</button>
      </div>
      <div class="dialog-body">
        <fieldset class="radio-strip">
          <legend class="panel-meta" style="margin-block-end: 6px;">選擇提示詞模板</legend>
          <label class="radio-chip">
            <input type="radio" name="prompt-tpl" value="general" checked autofocus />
            <span>模板一：通用跨 SoC 挑戰</span>
          </label>
          <label class="radio-chip">
            <input type="radio" name="prompt-tpl" value="single" />
            <span>模板二：單一 SoC 特化（套用目前晶片參數）</span>
          </label>
        </fieldset>
        <pre id="prompt-preview-box" class="prompt-preview" tabindex="0"></pre>
        <div id="prompt-copy-status" class="panel-meta" aria-live="polite">
          可直接複製並貼給任意 LLM，將回覆的 JS 程式碼貼入「JS 沙盒評測」執行。
        </div>
      </div>
      <div class="dialog-foot">
        <button id="btn-copy-prompt" type="button" class="btn btn-accent">一鍵複製提示詞</button>
        <button type="button" class="btn" command="close" commandfor="prompt-dialog">關閉</button>
      </div>
    </dialog>

    <dialog id="sandbox-dialog" class="dialog-wide" closedby="any" aria-labelledby="sandbox-dialog-title">
      <div class="dialog-head">
        <h1 id="sandbox-dialog-title" style="font-size: 1.25rem;">隔離沙盒 JS 調度器評測（Blob Web Worker）</h1>
        <button type="button" class="btn" command="close" commandfor="sandbox-dialog">關閉</button>
      </div>
      <div class="dialog-body">
        <p class="disclaimer-bar">${escapeHtmlAttr(SANDBOX_SECURITY_NOTE)}</p>
        <div class="csp-block">
          <strong>建議部署 CSP 標頭（保留 Google Fonts 載入並阻斷任意連線）：</strong><br />
          <code>${escapeHtmlAttr(RECOMMENDED_DEPLOY_CSP)}</code>
        </div>
        <div class="phase2-toolbar">
          <div class="field">
            <label for="sandbox-label-input">參賽名稱（選填，寫入排行榜用）</label>
            <input id="sandbox-label-input" type="text" placeholder="例如：LLM-Sample-v1" autofocus />
          </div>
          <div class="field">
            <label for="sandbox-duration-select">單級時長</label>
            <select id="sandbox-duration-select">
              <option value="30000">30s 正式標準時長（可計入正式榜）</option>
              <option value="10000">10s 快速煙霧驗證（沙盒預覽）</option>
            </select>
          </div>
          <div class="field">
            <label for="sandbox-suite-select">沙盒評測套件</label>
            <select id="sandbox-suite-select">
              <option value="official_hidden">正式隱藏微擾（強制 Blind / 50%）</option>
              <option value="dev">公開開發套件（Dev）</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="sandbox-code-editor">JavaScript 調度器程式碼（須定義 <code>decide(obs)</code>，可選 <code>reset(soc)</code>）</label>
          <textarea id="sandbox-code-editor" class="code-editor" spellcheck="false"></textarea>
        </div>
        <div class="progress-strip">
          <span id="sandbox-progress-label">待機</span>
          <progress id="sandbox-progress" max="100" value="0"></progress>
        </div>
        <div id="sandbox-status-box" class="status-box" aria-live="polite">
          尚未執行沙盒評測。單步逾時 50 ms 將直接呼叫 worker.terminate() 強制終止。
        </div>
      </div>
      <div class="dialog-foot">
        <button id="btn-sandbox-sample" type="button" class="btn">重設範例</button>
        <button id="btn-sandbox-loop-test" type="button" class="btn">測試無窮迴圈終止</button>
        <button id="btn-sandbox-cancel" type="button" class="btn" disabled>取消</button>
        <button id="btn-sandbox-save-lb" type="button" class="btn" disabled>寫入排行榜</button>
        <button id="btn-sandbox-run" type="button" class="btn btn-accent">執行沙盒評測</button>
      </div>
    </dialog>
  </div>
`;

// 元素參照
const socSelect = document.getElementById('soc-select') as HTMLSelectElement;
const schedulerSelect = document.getElementById('scheduler-select') as HTMLSelectElement;
const workloadSelect = document.getElementById('workload-select') as HTMLSelectElement;
const suiteSelect = document.getElementById('suite-select') as HTMLSelectElement;
const seedSelect = document.getElementById('seed-select') as HTMLSelectElement;
const speedSelect = document.getElementById('speed-select') as HTMLSelectElement;
const blindSwitch = document.getElementById('blind-switch') as HTMLInputElement;
const officialLockNote = document.getElementById('official-lock-note') as HTMLElement;
const coolingSlider = document.getElementById('cooling-slider') as HTMLInputElement;
const coolingOutput = document.getElementById('cooling-output') as HTMLOutputElement;
const btnStart = document.getElementById('btn-start') as HTMLButtonElement;
const btnPause = document.getElementById('btn-pause') as HTMLButtonElement;
const btnReset = document.getElementById('btn-reset') as HTMLButtonElement;
const btnSuite = document.getElementById('btn-suite') as HTMLButtonElement;
const btnSaveScoreLb = document.getElementById('btn-save-score-lb') as HTMLButtonElement;
const eligibilityBadge = document.getElementById('eligibility-badge') as HTMLElement;
const schedulerDisclaimer = document.getElementById('scheduler-disclaimer') as HTMLElement;
const progressLabel = document.getElementById('progress-label') as HTMLElement;
const simProgress = document.getElementById('sim-progress') as HTMLProgressElement;
const violationLabel = document.getElementById('violation-label') as HTMLElement;
const scoreTbody = document.getElementById('score-tbody') as HTMLTableSectionElement;
const socDialogBody = document.getElementById('soc-dialog-body') as HTMLElement;
const socDialogTitle = document.getElementById('soc-dialog-title') as HTMLElement;
const canvasEcg = document.getElementById('canvas-ecg') as HTMLCanvasElement;
const canvasCores = document.getElementById('canvas-cores') as HTMLCanvasElement;
const canvasThermal = document.getElementById('canvas-thermal') as HTMLCanvasElement;
const canvasPareto = document.getElementById('canvas-pareto') as HTMLCanvasElement;
const ecgSummary = document.getElementById('ecg-summary') as HTMLElement;
const paretoSummary = document.getElementById('pareto-summary') as HTMLElement;

const abASelect = document.getElementById('ab-a-select') as HTMLSelectElement;
const abBSelect = document.getElementById('ab-b-select') as HTMLSelectElement;
const btnRunAb = document.getElementById('btn-run-ab') as HTMLButtonElement;
const abTbody = document.getElementById('ab-tbody') as HTMLTableSectionElement;

const paretoYSelect = document.getElementById('pareto-y-select') as HTMLSelectElement;
const btnRunPareto = document.getElementById('btn-run-pareto') as HTMLButtonElement;
const btnRunCrossSoc = document.getElementById('btn-run-cross-soc') as HTMLButtonElement;
const crossSocTbody = document.getElementById('cross-soc-tbody') as HTMLTableSectionElement;

const lbFilterSelect = document.getElementById('lb-filter-select') as HTMLSelectElement;
const lbTbody = document.getElementById('lb-tbody') as HTMLTableSectionElement;
const lbStatus = document.getElementById('lb-status') as HTMLElement;
const btnLbExport = document.getElementById('btn-lb-export') as HTMLButtonElement;
const lbImportInput = document.getElementById('lb-import-input') as HTMLInputElement;
const btnLbClear = document.getElementById('btn-lb-clear') as HTMLButtonElement;

const promptPreviewBox = document.getElementById('prompt-preview-box') as HTMLElement;
const promptCopyStatus = document.getElementById('prompt-copy-status') as HTMLElement;
const btnCopyPrompt = document.getElementById('btn-copy-prompt') as HTMLButtonElement;

const sandboxLabelInput = document.getElementById('sandbox-label-input') as HTMLInputElement;
const sandboxDurationSelect = document.getElementById('sandbox-duration-select') as HTMLSelectElement;
const sandboxSuiteSelect = document.getElementById('sandbox-suite-select') as HTMLSelectElement;
const sandboxCodeEditor = document.getElementById('sandbox-code-editor') as HTMLTextAreaElement;
const sandboxProgressLabel = document.getElementById('sandbox-progress-label') as HTMLElement;
const sandboxProgress = document.getElementById('sandbox-progress') as HTMLProgressElement;
const sandboxStatusBox = document.getElementById('sandbox-status-box') as HTMLElement;
const btnSandboxSample = document.getElementById('btn-sandbox-sample') as HTMLButtonElement;
const btnSandboxLoopTest = document.getElementById('btn-sandbox-loop-test') as HTMLButtonElement;
const btnSandboxCancel = document.getElementById('btn-sandbox-cancel') as HTMLButtonElement;
const btnSandboxSaveLb = document.getElementById('btn-sandbox-save-lb') as HTMLButtonElement;
const btnSandboxRun = document.getElementById('btn-sandbox-run') as HTMLButtonElement;

const kpiTCore = document.getElementById('kpi-tcore') as HTMLElement;
const kpiHeadroom = document.getElementById('kpi-headroom') as HTMLElement;
const kpiTSkin = document.getElementById('kpi-tskin') as HTMLElement;
const kpiCap = document.getElementById('kpi-cap') as HTMLElement;
const kpiPower = document.getElementById('kpi-power') as HTMLElement;
const kpiLeak = document.getElementById('kpi-leak') as HTMLElement;
const kpiEnergy = document.getElementById('kpi-energy') as HTMLElement;
const kpiFrames = document.getElementById('kpi-frames') as HTMLElement;
const kpiDrop = document.getElementById('kpi-drop') as HTMLElement;
const kpiStatusTag = document.getElementById('kpi-status-tag') as HTMLElement;

abASelect.value = state.abSchedulerAId;
abBSelect.value = state.abSchedulerBId;
sandboxCodeEditor.value = DEFAULT_SANDBOX_SAMPLE_CODE;

// 建立模擬 Web Worker
const worker = new Worker(new URL('./workers/sim.worker.ts', import.meta.url), {
  type: 'module',
});

let dirtyDraw = true;
let rafId: number | null = null;
let sandboxAbort: AbortController | null = null;

function scheduleDraw(): void {
  dirtyDraw = true;
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    if (!dirtyDraw) return;
    dirtyDraw = false;
    drawAll();
  });
}

function drawAll(): void {
  const soc = getSoCById(state.socId);
  drawEcgChart(canvasEcg, state.frames);
  drawCoreMatrixChart(canvasCores, soc, state.latestTelemetry?.cores ?? []);
  drawThermalPowerChart(canvasThermal, soc, state.thermalHistory);
  const { frontierIds } = drawParetoChart(canvasPareto, state.paretoPoints, state.paretoYMetric);
  if (state.paretoPoints.length > 0) {
    paretoSummary.textContent = `共 ${state.paretoPoints.length} 點 / 前緣 ${frontierIds.length} 點`;
  }
}

function syncOfficialLocks(): void {
  const locked = state.suiteType === 'official_hidden';
  if (locked) {
    state.observationMode = 'blind';
    state.coolingStrength = 50;
    blindSwitch.checked = true;
    coolingSlider.value = '50';
    coolingOutput.textContent = '50%';
    coolingSlider.style.setProperty('--progress', '50%');
  }
  blindSwitch.disabled = locked;
  coolingSlider.disabled = locked;
  officialLockNote.textContent = locked ? '［正式評測已鎖定 Blind / 50%］' : '';
}

function updateEligibilityBadge(): void {
  const extremeCooling = state.coolingStrength === 0 || state.coolingStrength === 100;
  if (state.suiteType === 'official_hidden') {
    eligibilityBadge.className = 'badge badge-ok';
    eligibilityBadge.textContent = '● 正式隱藏微擾（鎖定 Blind / 50%）';
  } else if (state.observationMode === 'omniscient') {
    eligibilityBadge.className = 'badge badge-drop';
    eligibilityBadge.textContent = '▲ 全知視角（排除於正式榜）';
  } else if (extremeCooling || !state.isOfficialEligible || state.coolingStrength !== 50) {
    eligibilityBadge.className = 'badge badge-drop';
    eligibilityBadge.textContent = extremeCooling
      ? `▲ 沙盒極值散熱 ${state.coolingStrength}%（不計榜）`
      : '▲ 沙盒探索模式（不計入正式榜）';
  } else {
    eligibilityBadge.className = 'badge badge-ok';
    eligibilityBadge.textContent = '● 正式評分就緒（Blind / 50%）';
  }
}

function refreshPromptPreview(): void {
  const soc = getSoCById(state.socId);
  promptPreviewBox.textContent = buildFilledPromptText(
    promptRawMarkdown,
    state.promptTemplate,
    soc,
  );
}

function syncStaticMetadata(): void {
  const soc = getSoCById(state.socId);
  const sch = getSchedulerById(state.schedulerId);
  schedulerSelect.value = sch.id;
  schedulerDisclaimer.textContent = `${sch.name} — ${sch.styleDisclaimer}`;
  socDialogTitle.textContent = `${soc.name} — 參數來源與信心等級`;
  socDialogBody.innerHTML = renderSoCDetailContent(soc);
  refreshPromptPreview();
  syncOfficialLocks();
  updateEligibilityBadge();
}

function renderLeaderboardUI(note?: string): void {
  const visible = filterLeaderboardEntries(state.leaderboard, state.leaderboardFilter);
  const officialCount = state.leaderboard.filter(isStrictOfficialLeaderboardEntry).length;
  const previewCount = state.leaderboard.length - officialCount;
  lbTbody.innerHTML = renderLeaderboardTableBody(visible);
  lbStatus.textContent =
    note ??
    `正式榜 ${officialCount} 筆 / 開發與 10s 預覽 ${previewCount} 筆（目前顯示 ${visible.length} 筆）。`;
}

function pushLeaderboardEntry(entry: LeaderboardEntry): void {
  state.leaderboard = filterLeaderboardEntries([entry, ...state.leaderboard], 'all');
  saveLeaderboard(state.leaderboard);
  const isOfficial = isStrictOfficialLeaderboardEntry(entry);
  const bucketLabel = isOfficial ? '正式榜（30s）' : '開發／預覽分區';
  renderLeaderboardUI(`已寫入「${entry.label}」（${entry.totalScore.toFixed(1)} 分）至${bucketLabel}。`);
}

function updateKpis(): void {
  const t = state.latestTelemetry;
  if (t) {
    kpiTCore.textContent = `${t.tCoreC.toFixed(1)} °C`;
    kpiHeadroom.textContent = `熱餘量 ${(t.thermalHeadroom * 100).toFixed(0)}%`;
    kpiTSkin.textContent = `${t.tSkinC.toFixed(1)} °C`;
    kpiCap.textContent = `頻率上限 ${(t.thermalCapRatio * 100).toFixed(0)}%`;
    kpiPower.textContent = `${Math.round(t.totalPowerMw)} mW`;
    kpiLeak.textContent = `漏電 ${Math.round(t.leakagePowerMw)} mW`;
    kpiEnergy.textContent = `${(t.totalEnergyMj / 1000).toFixed(2)} J`;
    violationLabel.textContent = `違規 ${t.decisionViolations}`;
  } else {
    kpiTCore.textContent = '25.0 °C';
    kpiHeadroom.textContent = '熱餘量 100%';
    kpiTSkin.textContent = '25.0 °C';
    kpiCap.textContent = '頻率上限 100%';
    kpiPower.textContent = '0 mW';
    kpiLeak.textContent = '漏電 0 mW';
    kpiEnergy.textContent = '0.00 J';
    violationLabel.textContent = '違規 0';
  }

  const totalFrames = state.frames.length;
  kpiFrames.textContent = `完成幀 ${totalFrames}`;
  if (totalFrames > 0) {
    let drops = 0;
    let janks = 0;
    for (const f of state.frames) {
      if (f.droppedFrames > 0) drops += 1;
      if (f.droppedFrames >= 2) janks += 1;
    }
    const rate = (drops / totalFrames) * 100;
    kpiDrop.textContent = `${rate.toFixed(2)}%`;
    kpiStatusTag.textContent = janks > 0 ? `◆ JANK ${janks}` : drops > 0 ? `▲ DROP-1 ${drops}` : '● OK';
    ecgSummary.textContent = `總幀 ${totalFrames} / 掉幀 ${drops} / 嚴重 ${janks}`;
  } else {
    kpiDrop.textContent = '0.00%';
    kpiStatusTag.textContent = '● OK';
    ecgSummary.textContent = '等待資料';
  }

  progressLabel.textContent = `${(state.elapsedMs / 1000).toFixed(1)} / ${(state.durationMs / 1000).toFixed(1)} s`;
  simProgress.value = Math.round(state.progress * 100);
}

function sendWorker(msg: WorkerInboundMessage): void {
  worker.postMessage(msg);
}

function resetRunState(): void {
  sendWorker({ type: 'STOP' });
  state.running = false;
  state.hasStarted = false;
  state.latestTelemetry = null;
  state.frames = [];
  state.thermalHistory = [];
  state.lastSampledTimeMs = -1;
  state.progress = 0;
  state.elapsedMs = 0;
  state.isOfficialEligible = state.observationMode === 'blind' && state.coolingStrength === 50;
  btnStart.disabled = false;
  btnStart.textContent = '開始模擬';
  btnPause.disabled = true;
  btnPause.textContent = '暫停';
  updateEligibilityBadge();
  updateKpis();
  scheduleDraw();
}

worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
  const msg = event.data;
  if (msg.type === 'BATCH') {
    state.latestTelemetry = msg.telemetry;
    state.isOfficialEligible = msg.telemetry.isOfficialEligible;
    state.progress = msg.progress;
    state.elapsedMs = msg.elapsedMs;
    state.durationMs = msg.durationMs;

    for (const f of msg.frameWindow) {
      state.frames.push(f);
    }
    if (state.frames.length > 600) {
      state.frames.splice(0, state.frames.length - 600);
    }

    if (
      state.lastSampledTimeMs < 0 ||
      msg.telemetry.timeMs - state.lastSampledTimeMs >= 100
    ) {
      state.lastSampledTimeMs = msg.telemetry.timeMs;
      state.thermalHistory.push({
        timeMs: msg.telemetry.timeMs,
        tCoreC: msg.telemetry.tCoreC,
        tSkinC: msg.telemetry.tSkinC,
        totalPowerMw: msg.telemetry.totalPowerMw,
      });
    }

    updateEligibilityBadge();
    updateKpis();
    scheduleDraw();
  } else if (msg.type === 'DONE') {
    state.running = false;
    state.progress = 1;
    btnStart.disabled = false;
    btnStart.textContent = '重新模擬';
    btnPause.disabled = true;
    state.summaries = [msg.summary];
    btnSaveScoreLb.disabled = true;
    scoreTbody.innerHTML = renderScoreTableBody(state.summaries);
    updateEligibilityBadge();
    updateKpis();
    scheduleDraw();
  } else if (msg.type === 'SUITE_RESULT') {
    state.suiteRunning = false;
    btnSuite.disabled = false;
    btnSuite.textContent = '執行四級基準跑分';
    state.summaries = msg.summaries;
    btnSaveScoreLb.disabled = msg.summaries.length < 4;
    scoreTbody.innerHTML = renderScoreTableBody(state.summaries);
    scheduleDraw();
  } else if (msg.type === 'AB_SUITE_RESULT') {
    state.abRunning = false;
    btnRunAb.disabled = false;
    btnRunAb.textContent = '啟動 A/B 四級競速';
    state.abSummariesA = msg.summariesA;
    state.abSummariesB = msg.summariesB;
    abTbody.innerHTML = renderAbRaceTableBody(msg.summariesA, msg.summariesB);
  } else if (msg.type === 'PARETO_MATRIX_RESULT') {
    state.paretoRunning = false;
    btnRunPareto.disabled = false;
    btnRunPareto.textContent = '計算帕累托前緣';
    state.paretoPoints = msg.rows.map((r) => {
      const agg = computeCrossScenarioAggregate(r.summaries.map((s) => s.score));
      return {
        id: r.schedulerId,
        label: r.shortLabel,
        fluency: agg.avgFluency,
        thermal: agg.avgThermal,
        efficiency: agg.avgEfficiency,
        total: agg.finalAggregate,
      };
    });
    if (state.lastSandboxResult?.ok && state.lastSandboxResult.summaries.length === 4) {
      const customAgg = computeCrossScenarioAggregate(
        state.lastSandboxResult.summaries.map((s) => s.score),
      );
      state.paretoPoints.push({
        id: 'custom-sandbox',
        label: `Custom#${state.lastSandboxResult.codeHash.slice(0, 4)}`,
        fluency: customAgg.avgFluency,
        thermal: customAgg.avgThermal,
        efficiency: customAgg.avgEfficiency,
        total: customAgg.finalAggregate,
        isCustom: true,
      });
    }
    scheduleDraw();
  } else if (msg.type === 'CROSS_SOC_COMPARATOR_RESULT') {
    state.crossSocRunning = false;
    btnRunCrossSoc.disabled = false;
    btnRunCrossSoc.textContent = '計算目前調度器跨 8 顆 SoC';
    state.crossSocRows = msg.rows;
    crossSocTbody.innerHTML = renderCrossSoCTableBody(msg.rows);
  } else if (msg.type === 'STATE') {
    state.running = msg.running;
    state.isOfficialEligible = msg.isOfficialEligible;
    updateEligibilityBadge();
  }
};

// 控制項事件綁定
socSelect.addEventListener('change', () => {
  state.socId = socSelect.value;
  const soc = getSoCById(state.socId);
  state.schedulerId = soc.defaultSchedulerId;
  state.paretoPoints = [];
  paretoSummary.textContent = 'SoC 已變更，請重新計算';
  syncStaticMetadata();
  resetRunState();
});

schedulerSelect.addEventListener('change', () => {
  state.schedulerId = schedulerSelect.value;
  syncStaticMetadata();
  resetRunState();
});

workloadSelect.addEventListener('change', () => {
  state.workloadTier = workloadSelect.value as WorkloadTier;
  resetRunState();
});

suiteSelect.addEventListener('change', () => {
  state.suiteType = suiteSelect.value as SuiteType;
  seedSelect.innerHTML = seedOptionsHtml(state.suiteType);
  state.seed = seedSelect.value;
  syncOfficialLocks();
  updateEligibilityBadge();
  resetRunState();
});

seedSelect.addEventListener('change', () => {
  state.seed = seedSelect.value;
  resetRunState();
});

speedSelect.addEventListener('change', () => {
  state.speed = Number(speedSelect.value);
  if (state.hasStarted) {
    sendWorker({ type: 'SET_SPEED', speed: state.speed });
  }
});

blindSwitch.addEventListener('change', () => {
  if (state.suiteType === 'official_hidden') return;
  state.observationMode = blindSwitch.checked ? 'blind' : 'omniscient';
  resetRunState();
});

coolingSlider.addEventListener('input', () => {
  if (state.suiteType === 'official_hidden') return;
  const val = Number(coolingSlider.value);
  state.coolingStrength = val;
  coolingOutput.textContent = `${val}%`;
  coolingSlider.style.setProperty('--progress', `${val}%`);
  if (val === 0 || val === 100 || (state.hasStarted && val !== 50)) {
    state.isOfficialEligible = false;
  }
  updateEligibilityBadge();
  if (state.hasStarted) {
    sendWorker({ type: 'SET_COOLING', coolingStrength: val });
  }
});

btnStart.addEventListener('click', () => {
  state.frames = [];
  state.thermalHistory = [];
  state.lastSampledTimeMs = -1;
  state.progress = 0;
  state.elapsedMs = 0;
  state.hasStarted = true;
  state.running = true;
  state.isOfficialEligible = state.observationMode === 'blind' && state.coolingStrength === 50;
  btnStart.disabled = true;
  btnPause.disabled = false;
  btnPause.textContent = '暫停';
  updateEligibilityBadge();
  sendWorker({
    type: 'START',
    socId: state.socId,
    schedulerId: state.schedulerId,
    workloadTier: state.workloadTier,
    seed: state.seed,
    suiteType: state.suiteType,
    observationMode: state.observationMode,
    coolingStrength: state.coolingStrength,
    speed: state.speed,
  });
});

btnPause.addEventListener('click', () => {
  if (!state.hasStarted) return;
  if (state.running) {
    sendWorker({ type: 'PAUSE' });
    state.running = false;
    btnPause.textContent = '繼續';
  } else {
    sendWorker({ type: 'RESUME' });
    state.running = true;
    btnPause.textContent = '暫停';
  }
});

btnReset.addEventListener('click', () => {
  resetRunState();
});

btnSuite.addEventListener('click', () => {
  if (state.suiteRunning) return;
  state.suiteRunning = true;
  btnSuite.disabled = true;
  btnSuite.textContent = '計算四級跑分中…';
  sendWorker({
    type: 'RUN_BENCHMARK_SUITE',
    socId: state.socId,
    schedulerId: state.schedulerId,
    seed: state.seed,
    suiteType: state.suiteType,
    observationMode: state.observationMode,
    coolingStrength: state.coolingStrength,
  });
});

btnSaveScoreLb.addEventListener('click', () => {
  if (state.summaries.length < 4) return;
  const first = state.summaries[0]!;
  const agg = computeCrossScenarioAggregate(state.summaries.map((s) => s.score));
  const baselineRow = state.crossSocRows.find((r) => r.socId === first.socId);
  const entry: LeaderboardEntry = {
    id: `lb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    label: first.schedulerName,
    socId: first.socId,
    socName: first.socName,
    schedulerId: first.schedulerId,
    schedulerName: first.schedulerName,
    suiteType: state.suiteType,
    seedSet: first.seed,
    observationMode: first.observationMode,
    coolingStrength: first.coolingStrength,
    durationMs: first.metrics.durationMs,
    simVersion: first.simVersion,
    promptVersion: PROMPT_VERSION,
    codeHash: 'builtin',
    avgFluency: agg.avgFluency,
    avgThermal: agg.avgThermal,
    avgEfficiency: agg.avgEfficiency,
    avgSpeed: agg.avgSpeed,
    dampingMultiplier: agg.dampingMultiplier,
    totalScore: agg.finalAggregate,
    deltaVsBaseline:
      baselineRow !== undefined
        ? Math.round((agg.finalAggregate - baselineRow.baselineTotal) * 10) / 10
        : null,
    isOfficialEligible:
      state.suiteType === 'official_hidden' &&
      first.observationMode === 'blind' &&
      first.coolingStrength === 50 &&
      Math.round(first.metrics.durationMs) === 30000 &&
      state.summaries.every((s) => s.score.isOfficialEligible),
    timestamp: new Date().toISOString(),
  };
  pushLeaderboardEntry(entry);
});

// A/B 競速
btnRunAb.addEventListener('click', () => {
  if (state.abRunning) return;
  state.abRunning = true;
  state.abSchedulerAId = abASelect.value;
  state.abSchedulerBId = abBSelect.value;
  btnRunAb.disabled = true;
  btnRunAb.textContent = '競速計算中…';
  sendWorker({
    type: 'RUN_AB_SUITE',
    socId: state.socId,
    schedulerAId: state.abSchedulerAId,
    schedulerBId: state.abSchedulerBId,
    seed: state.seed,
    suiteType: state.suiteType,
    observationMode: state.observationMode,
    coolingStrength: state.coolingStrength,
  });
});

// 帕累托前緣
paretoYSelect.addEventListener('change', () => {
  state.paretoYMetric = paretoYSelect.value as ParetoYMetric;
  scheduleDraw();
});

btnRunPareto.addEventListener('click', () => {
  if (state.paretoRunning) return;
  state.paretoRunning = true;
  btnRunPareto.disabled = true;
  btnRunPareto.textContent = '計算 7×4 矩陣中…';
  sendWorker({
    type: 'RUN_PARETO_MATRIX',
    socId: state.socId,
    seed: state.seed,
    suiteType: state.suiteType,
    observationMode: state.observationMode,
    coolingStrength: state.coolingStrength,
  });
});

// 跨 8 顆 SoC 比較
btnRunCrossSoc.addEventListener('click', () => {
  if (state.crossSocRunning) return;
  state.crossSocRunning = true;
  btnRunCrossSoc.disabled = true;
  btnRunCrossSoc.textContent = '跨 8 顆 SoC 計算中…';
  sendWorker({
    type: 'RUN_CROSS_SOC_COMPARATOR',
    schedulerId: state.schedulerId,
    seed: state.seed,
    suiteType: state.suiteType,
    observationMode: state.observationMode,
    coolingStrength: state.coolingStrength,
  });
});

// 排行榜操作
lbFilterSelect.addEventListener('change', () => {
  state.leaderboardFilter = lbFilterSelect.value as LeaderboardFilter;
  renderLeaderboardUI();
});

lbTbody.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const delBtn = target.closest<HTMLButtonElement>('button[data-delete-entry]');
  if (!delBtn) return;
  const id = delBtn.dataset.deleteEntry;
  state.leaderboard = state.leaderboard.filter((item) => item.id !== id);
  saveLeaderboard(state.leaderboard);
  renderLeaderboardUI(`已刪除紀錄，目前剩餘 ${state.leaderboard.length} 筆。`);
});

btnLbExport.addEventListener('click', () => {
  const blob = new Blob([exportLeaderboardJson(state.leaderboard)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `cpu-sched-bench-leaderboard-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  lbStatus.textContent = `已匯出 ${state.leaderboard.length} 筆 JSON 紀錄。`;
});

lbImportInput.addEventListener('change', async () => {
  const file = lbImportInput.files?.[0];
  if (!file) return;
  const text = await file.text();
  const parsed = parseImportedLeaderboardJson(text);
  lbImportInput.value = '';
  if (!parsed.ok) {
    lbStatus.textContent = `匯入失敗：${parsed.error}`;
    return;
  }
  const existingIds = new Set(state.leaderboard.map((e) => e.id));
  const merged = [...state.leaderboard];
  let added = 0;
  for (const item of parsed.entries) {
    if (!existingIds.has(item.id)) {
      merged.push(item);
      existingIds.add(item.id);
      added += 1;
    }
  }
  merged.sort((a, b) => b.totalScore - a.totalScore);
  state.leaderboard = merged;
  saveLeaderboard(state.leaderboard);
  renderLeaderboardUI(
    `匯入完成：新增 ${added} 筆，忽略重複／已存在 ${parsed.entries.length - added} 筆，拒絕格式不符 ${parsed.rejectedCount} 筆。`,
  );
});

btnLbClear.addEventListener('click', () => {
  state.leaderboard = [];
  saveLeaderboard([]);
  renderLeaderboardUI('已清空本機排行榜。');
});

// LLM 出題提示詞對話框
for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="prompt-tpl"]')) {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    state.promptTemplate = radio.value as 'general' | 'single';
    refreshPromptPreview();
  });
}

btnCopyPrompt.addEventListener('click', async () => {
  const text = promptPreviewBox.textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    promptCopyStatus.textContent = `已複製 ${state.promptTemplate === 'general' ? '通用跨 SoC' : '單一 SoC 特化'} 提示詞（promptVersion ${PROMPT_VERSION}，共 ${text.length} 字元）。`;
  } catch {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(promptPreviewBox);
    sel?.removeAllRanges();
    sel?.addRange(range);
    promptCopyStatus.textContent = '瀏覽器限制自動寫入剪貼簿，已全選文字，請按 Ctrl+C 複製。';
  }
});

// 隔離沙盒對話框
btnSandboxSample.addEventListener('click', () => {
  sandboxCodeEditor.value = DEFAULT_SANDBOX_SAMPLE_CODE;
  sandboxStatusBox.className = 'status-box';
  sandboxStatusBox.textContent = '已載入範例調度器程式碼。';
});

btnSandboxLoopTest.addEventListener('click', () => {
  sandboxCodeEditor.value = 'function decide(obs) {\n  while (true) {}\n}';
  sandboxStatusBox.className = 'status-box';
  sandboxStatusBox.textContent = '已載入無窮迴圈測試腳本，點擊「執行沙盒評測」驗證 watchdog worker.terminate()。';
});

btnSandboxCancel.addEventListener('click', () => {
  sandboxAbort?.abort();
});

btnSandboxRun.addEventListener('click', async () => {
  if (sandboxAbort) return;
  const soc = getSoCById(state.socId);
  const suiteType = sandboxSuiteSelect.value as SuiteType;
  const seed =
    suiteType === 'official_hidden' ? OFFICIAL_HIDDEN_SEEDS[0]! : PUBLIC_DEV_SEEDS[0]!.id;
  const durationMs = Number(sandboxDurationSelect.value);
  const userCode = sandboxCodeEditor.value;

  sandboxAbort = new AbortController();
  btnSandboxRun.disabled = true;
  btnSandboxLoopTest.disabled = true;
  btnSandboxCancel.disabled = false;
  btnSandboxSaveLb.disabled = true;
  sandboxStatusBox.className = 'status-box';
  sandboxStatusBox.textContent = `初始化 Blob Worker 沙盒（${soc.name} / ${suiteType} / ${durationMs / 1000}s）…`;
  sandboxProgress.value = 0;

  try {
    const result = await runSandboxSuiteEvaluation({
      userCode,
      soc,
      suiteType,
      seed,
      observationMode: suiteType === 'official_hidden' ? 'blind' : state.observationMode,
      coolingStrength: suiteType === 'official_hidden' ? 50 : state.coolingStrength,
      durationMs,
      signal: sandboxAbort.signal,
      onProgress: (p) => {
        const overall =
          ((p.tierIndex + p.elapsedMs / Math.max(1, p.durationMs)) / p.tierTotal) * 100;
        sandboxProgress.value = Math.round(overall);
        sandboxProgressLabel.textContent = `${p.tierLabel} (${p.tierIndex + 1}/${p.tierTotal}) · ${(p.elapsedMs / 1000).toFixed(1)}s`;
      },
    });
    state.lastSandboxResult = result;

    if (!result.ok) {
      sandboxStatusBox.className = 'status-box is-error';
      sandboxStatusBox.textContent = [
        `狀態：${result.status ?? 'ERROR'}`,
        `codeHash：#${result.codeHash}`,
        `Worker 重建次數：${result.workerRebuildCount}`,
        result.lastTickMs !== undefined && result.lastTickMs >= 0
          ? `最後執行 tick：${result.lastTickMs} ms`
          : '',
        `訊息：${result.error ?? '未知錯誤'}`,
      ]
        .filter(Boolean)
        .join('\n');
      sandboxProgressLabel.textContent = '已中止／已終止';
    } else {
      const agg = computeCrossScenarioAggregate(result.summaries.map((s) => s.score));
      const eligible =
        durationMs === 30000 && result.summaries.every((s) => s.score.isOfficialEligible);
      sandboxProgress.value = 100;
      sandboxProgressLabel.textContent = '4/4 完成';
      sandboxStatusBox.className = 'status-box is-ok';
      sandboxStatusBox.textContent = [
        `狀態：PASS（4 級負載完成）`,
        `codeHash：#${result.codeHash}`,
        `Worker 重建次數：${result.workerRebuildCount}（每級獨立 reset 隔離）`,
        `違規鉗制次數：${result.violations}`,
        `跨四級總分：${agg.finalAggregate.toFixed(1)}（流暢 ${agg.avgFluency.toFixed(1)} / 溫控 ${agg.avgThermal.toFixed(1)} / 省電 ${agg.avgEfficiency.toFixed(1)} / 速度 ${agg.avgSpeed.toFixed(1)}，阻尼 ×${agg.dampingMultiplier.toFixed(3)}）`,
        `正式榜資格：${eligible ? '符合（30s / Blind / 50%）' : '僅沙盒預覽（非 30s 或非正式設定）'}`,
      ].join('\n');
      state.summaries = result.summaries;
      scoreTbody.innerHTML = renderScoreTableBody(result.summaries);
      btnSandboxSaveLb.disabled = false;
      btnSaveScoreLb.disabled = false;
    }
  } finally {
    sandboxAbort = null;
    btnSandboxRun.disabled = false;
    btnSandboxLoopTest.disabled = false;
    btnSandboxCancel.disabled = true;
  }
});

btnSandboxSaveLb.addEventListener('click', () => {
  const res = state.lastSandboxResult;
  if (!res || !res.ok || res.summaries.length < 4) return;
  const soc = getSoCById(res.summaries[0]!.socId);
  const agg = computeCrossScenarioAggregate(res.summaries.map((s) => s.score));
  const customLabel = sandboxLabelInput.value.trim() || `沙盒策略 #${res.codeHash.slice(0, 6)}`;
  const baselineRow = state.crossSocRows.find((r) => r.socId === soc.id);
  const eligible =
    res.suiteType === 'official_hidden' &&
    res.durationMs === 30000 &&
    res.summaries[0]!.observationMode === 'blind' &&
    res.summaries[0]!.coolingStrength === 50 &&
    res.summaries.every((s) => s.score.isOfficialEligible);
  pushLeaderboardEntry({
    id: `sb-${Date.now()}-${res.codeHash.slice(0, 6)}`,
    label: customLabel,
    socId: soc.id,
    socName: soc.name,
    schedulerId: 'custom-sandbox',
    schedulerName: `沙盒 (${res.codeHash.slice(0, 8)})`,
    suiteType: res.suiteType,
    seedSet: res.seed,
    observationMode: res.summaries[0]!.observationMode,
    coolingStrength: res.summaries[0]!.coolingStrength,
    durationMs: res.durationMs,
    simVersion: SIM_VERSION,
    promptVersion: PROMPT_VERSION,
    codeHash: res.codeHash,
    avgFluency: agg.avgFluency,
    avgThermal: agg.avgThermal,
    avgEfficiency: agg.avgEfficiency,
    avgSpeed: agg.avgSpeed,
    dampingMultiplier: agg.dampingMultiplier,
    totalScore: agg.finalAggregate,
    deltaVsBaseline:
      baselineRow !== undefined
        ? Math.round((agg.finalAggregate - baselineRow.baselineTotal) * 10) / 10
        : null,
    isOfficialEligible: eligible,
    timestamp: new Date().toISOString(),
  });
  sandboxStatusBox.textContent += `\n已寫入排行榜：「${customLabel}」`;
});

// 主題切換（radio 與跨分頁同步）
const themeRadios = document.querySelectorAll<HTMLInputElement>('input[name="theme-mode"]');
function syncThemeRadios(): void {
  const cur = getStoredTheme();
  for (const r of themeRadios) {
    r.checked = r.value === cur;
  }
}
for (const r of themeRadios) {
  r.addEventListener('change', () => {
    if (!r.checked) return;
    const val = r.value as 'light' | 'dark' | 'light dark';
    applyTheme(val);
    scheduleDraw();
  });
}
window.addEventListener('storage', (e) => {
  if (e.key === THEME_STORAGE_KEY) {
    const val = getStoredTheme();
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', val);
    syncThemeRadios();
    scheduleDraw();
  }
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  scheduleDraw();
});
window.addEventListener('resize', () => {
  scheduleDraw();
});

// 初始化
syncThemeRadios();
syncStaticMetadata();
updateKpis();
coolingSlider.style.setProperty('--progress', `${state.coolingStrength}%`);
scheduleDraw();
void loadConditionalPolyfills();
