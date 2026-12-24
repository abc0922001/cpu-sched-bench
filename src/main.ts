// 僅匯入必要拉丁文與字重子集以控制打包體積
import '@fontsource-variable/google-sans-flex/wght.css';
import '@fontsource-variable/stix-two-text/wght.css';
import '@fontsource/intel-one-mono/latin-400.css';
import '@fontsource/intel-one-mono/latin-500.css';

import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/components.css';

import { PHASE1_SCHEDULERS, getSchedulerById } from './schedulers/index';
import type {
  BenchmarkRunSummary,
  FrameRecord,
  ObservationMode,
  SimTickTelemetry,
  WorkloadTier,
} from './sim/types';
import { PHASE1_SOCS, getSoCById } from './socs/registry';
import { drawCoreMatrixChart } from './ui/canvas-core-matrix';
import { drawEcgChart } from './ui/canvas-ecg';
import { drawThermalPowerChart, type ThermalPowerPoint } from './ui/canvas-thermal-power';
import { renderSoCDetailContent } from './ui/dialogs';
import { renderScoreTableBody } from './ui/score-panel';
import { PUBLIC_DEV_SEEDS, WORKLOAD_TIERS } from './workloads/suites';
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
}

const initialSoC = PHASE1_SOCS[0]!;
const state: AppState = {
  socId: initialSoC.id,
  schedulerId: initialSoC.defaultSchedulerId,
  workloadTier: 'heavy',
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
};

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Missing #app root element');
}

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
          純 CPU 子系統調度競技場（不模擬 GPU / NPU / Modem / DRAM）。所有風格調度器均為概念近似，非原廠韌體實作。
        </p>
      </div>
      <div class="header-actions">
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
            <label for="soc-select">代表性 SoC（自動帶入風格）</label>
            <select id="soc-select">
              ${PHASE1_SOCS.map((s) => `<option value="${s.id}">${s.name}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="scheduler-select">調度演算法（可手動覆寫）</label>
            <select id="scheduler-select">
              ${PHASE1_SCHEDULERS.map((s) => `<option value="${s.id}">${s.name}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="workload-select">負載等級（30s 標準時長）</label>
            <select id="workload-select">
              ${WORKLOAD_TIERS.map((w) => `<option value="${w.id}">${w.label}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="seed-select">公開開發 Seed</label>
            <select id="seed-select">
              ${PUBLIC_DEV_SEEDS.map((s) => `<option value="${s.id}">${s.label}</option>`).join('')}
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
            <span id="cooling-hint" class="panel-meta">50% 標稱手機被動散熱（0%/100% 僅沙盒）</span>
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
          <span class="panel-meta">跨四級彙總才套用流暢／溫控平滑阻尼；速度 15 分不具否決權</span>
        </div>
        <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="score-table-caption">
          <table class="data-table">
            <caption id="score-table-caption">Phase 1 基準跑分明細（保留一位小數）</caption>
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
    </main>

    <footer class="site-footer">
      <span>cpu-sched-bench · Phase 1 校準版本（simVersion 0.1.0-phase1）</span>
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
  </div>
`;

// 元素參照
const socSelect = document.getElementById('soc-select') as HTMLSelectElement;
const schedulerSelect = document.getElementById('scheduler-select') as HTMLSelectElement;
const workloadSelect = document.getElementById('workload-select') as HTMLSelectElement;
const seedSelect = document.getElementById('seed-select') as HTMLSelectElement;
const speedSelect = document.getElementById('speed-select') as HTMLSelectElement;
const blindSwitch = document.getElementById('blind-switch') as HTMLInputElement;
const coolingSlider = document.getElementById('cooling-slider') as HTMLInputElement;
const coolingOutput = document.getElementById('cooling-output') as HTMLOutputElement;
const btnStart = document.getElementById('btn-start') as HTMLButtonElement;
const btnPause = document.getElementById('btn-pause') as HTMLButtonElement;
const btnReset = document.getElementById('btn-reset') as HTMLButtonElement;
const btnSuite = document.getElementById('btn-suite') as HTMLButtonElement;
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
const ecgSummary = document.getElementById('ecg-summary') as HTMLElement;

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

// 建立模擬 Web Worker
const worker = new Worker(new URL('./workers/sim.worker.ts', import.meta.url), {
  type: 'module',
});

let dirtyDraw = true;
let rafId: number | null = null;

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
}

function updateEligibilityBadge(): void {
  const extremeCooling = state.coolingStrength === 0 || state.coolingStrength === 100;
  if (state.observationMode === 'omniscient') {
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

function syncStaticMetadata(): void {
  const soc = getSoCById(state.socId);
  const sch = getSchedulerById(state.schedulerId);
  schedulerSelect.value = sch.id;
  schedulerDisclaimer.textContent = `${sch.name} — ${sch.styleDisclaimer}`;
  socDialogTitle.textContent = `${soc.name} — 參數來源與信心等級`;
  socDialogBody.innerHTML = renderSoCDetailContent(soc);
  updateEligibilityBadge();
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
    scoreTbody.innerHTML = renderScoreTableBody(state.summaries);
    updateEligibilityBadge();
    updateKpis();
    scheduleDraw();
  } else if (msg.type === 'SUITE_RESULT') {
    state.suiteRunning = false;
    btnSuite.disabled = false;
    btnSuite.textContent = '執行四級基準跑分';
    state.summaries = msg.summaries;
    scoreTbody.innerHTML = renderScoreTableBody(state.summaries);
    scheduleDraw();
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
  // 切換 SoC 自動帶入對應風格近似調度器
  state.schedulerId = soc.defaultSchedulerId;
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
  state.observationMode = blindSwitch.checked ? 'blind' : 'omniscient';
  resetRunState();
});

coolingSlider.addEventListener('input', () => {
  const val = Number(coolingSlider.value);
  state.coolingStrength = val;
  coolingOutput.textContent = `${val}%`;
  coolingSlider.style.setProperty('--progress', `${val}%`);
  if (val === 0 || val === 100 || (state.hasStarted && val !== 50)) {
    state.isOfficialEligible = false;
  }
  updateEligibilityBadge();
  // 運行中無縫調整，絕不重置模擬狀態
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
    observationMode: state.observationMode,
    coolingStrength: state.coolingStrength,
  });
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
