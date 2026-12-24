# AGENTS.md — `cpu-sched-bench` AI Agent 交接手冊

## 專案定位與邊界
- **純前端 CPU 調度演算法競技場**（Vite + TypeScript strict + Canvas 2D + Web Worker + Vitest），零後端。
- **嚴格純 CPU 範疇**：只模擬核心運算、叢集共享時脈 DVFS、遷移成本、溫度相依漏電與二階 RC 熱網路。絕不引入 GPU / NPU / Modem / ISP / DRAM 模型；`120fps`（`8.3333 ms`）僅代表 CPU 端 `UI → RenderThread` 幀準備死線。
- **誠實標註**：內建風格策略（`Pixel*` / `WALT*` / `MTK-EAS*` / `Clutch*`）必須維持 `styleDisclaimer`；`FieldProvenance` **僅在具確切公開來源 URL 時才可標記 `confidence: 'high'`**，其餘如實標記 `medium` / `low`。

## 瀏覽器支援與 Polyfill 政策
- 原生 `<dialog>`、`color-scheme`、`light-dark()`、`@container` 屬 Baseline Widely Available。
- 對於 Newly/Limited Available 特性（`command`/`commandfor`、`[popover]`、`<input type="checkbox" switch>`），一律採**特徵偵測動態載入（僅在缺乏原生支援時才 `import()`）**，禁止無條件打包或載入 polyfill。
- 不採用單一引擎 volatile 的 `canvas-html`；所有 Canvas 圖表均包覆 `<figure>` + `<figcaption>` + 同步語意摘要。

## 設計系統與視覺規範
- 所有 UI 一律以專案根目錄覆寫後的 `DESIGN.md` 為準：
  - 預設淺色暖紙底 `#FAF8F2`、表面 `#F0EBDA`（無 `localStorage` 時防 FOUC 內聯腳本將 `color-scheme` 設為 `light`）。
  - `#CDBB83` 嚴格僅作填色與裝飾，禁止當淺底文字色；原生 `accent-color` 使用 `light-dark(#6E5D28, #CDBB83)` 避免 Safari/Android Chrome 勾選符號對比不足。
  - 禁用任何 Retool 品牌色（`#518dd2`、`#151515`、`#242424`、`#433e38`）或字體（`Saans`、`Px Grotesk`）。
  - 禁止僅靠紅綠區分狀態；ECG 圖表窄柱頂部必須保留 `▲` / `◆` 幾何標記。

## 核心模擬不變量與已知取捨
1. **亞毫秒插值**：`src/sim/engine.ts` 於 1ms 主迴圈內做步內連續時間插值並支援同 tick `UI → RenderThread` 串接，精確區分 `8.3ms` 與 `8.5ms`。
2. **熱網路**：二階 RC 採 2×2 隱式 Backward Euler 解析解；漏電功耗採前一 tick `T_core^(n-1)` 半隱式解耦；整數 `100%` 散熱直接走恆溫解析分支。`C_skin` 為**局部均熱板／中框等效熱容**，使 30 秒 `heavy`/`extreme` 能呈現軟降頻轉折。
3. **盲測防洩密**：`src/sim/observation-filter.ts` 採白名單重建純物件（禁用展開或 `delete`）；`ioWaitRatio` 嚴格由歷史阻塞時間計算，絕不讀取負載設定。
4. **即時散熱資格保護**：運行中 `SET_COOLING` 不重置模擬狀態；一旦觸及 `0%`、`100%` 或偏離 `50%`，永久鎖定 `isOfficialEligible = false`。
5. **Blob Web Worker 沙盒邊界聲明**：`src/workers/sandbox-bootstrap.ts` 與 `sandbox-host.ts` 僅旨在防誤觸 API 汙染與同步無窮迴圈強制終止（`worker.terminate()` 不卡死主畫面），非瀏覽器級惡意代碼安全沙盒。
6. **沙盒實作踩坑與取捨**：
   - 使用者程式碼直接包裹於 IIFE（不使用 `new Function` / `eval`），更相容嚴格 CSP `script-src 'self'`；`RECOMMENDED_DEPLOY_CSP` 僅作部署建議，不寫死於 `index.html` 以免阻斷 Vite HMR。
   - Blob Worker 的 Object URL 延後至 `READY` / `INIT_ERROR` / `dispose()` 才 `URL.revokeObjectURL()`，避免 Chromium/Edge 非同步載入 module worker 時競態失敗。
   - `SimulationEngine` 拆分 `prepareStep()` / `commitStep()` 供 `src/workers/sandbox-runner.ts` 以 1ms 因果逐 tick 驅動沙盒，避免複製物理邏輯。
   - 任何插入 `innerHTML` 的文字常數（如含 `<iframe sandbox="allow-scripts">` 字樣的 `SANDBOX_SECURITY_NOTE`）必先經 `escapeHtmlAttr()` 跳脫，避免瀏覽器將說明文字誤解析為未閉合 HTML 標籤。
7. **`WALT*` 修正紀錄（Phase 2）**：修正 `src/schedulers/walt-style.ts` 先前將高 `recentWindowDemand` 的 `bg_compute` 與 `interactive_burst` 混為同一佇列造成餓死的問題（`8s Gen 3` 由 `71.7` 回升至 `86.6`，掉幀 `0.00%`）。
8. **跨 SoC 比較不變量**：`src/scoring/comparator.ts` 同時呈現絕對分與 `Δ vs. Balanced Baseline`；由於各晶片 `R_sa_nom` 與 `oppDynamicEnergySpreadRatio`（例如 `A20 Pro` 為 `6.7×`）不同，不可單憑絕對省電分跨晶片比較硬體優劣。
9. **版本與隱藏微擾**：`SIM_VERSION = '0.2.0-phase2'`、`PROMPT_VERSION = '1.1.0'`（`1.1.0` 補齊 `reset(soc)` `SoCProfile` 契約，含 `ipcFactor` 與 `opps[].dynamicPowerMw`；`docs/LLM_BENCHMARK_REPORT.md` 保留 `1.0.0` 歷史實測紀錄）；`official_hidden` 套件強制鎖定 `blind`、`coolingStrength = 50`，並將 `deriveOfficialPerturbation(seed)` 產生的 `tEnvC`（`23–27°C`）傳入 `SimulationEngine`。
10. **`Pixel*` 修正紀錄（Phase 2.1）**：修正 `src/schedulers/pixel-style.ts` 先前在 `headroom < 0.42` 時跳過 `tier === 'big'` 並把前景幀丟給慢速 `mid` 的 Bug（`8s Gen 4` 由 `74.1` 回升至 `86.3`、`Dimensity 9400` 由 `76.2` 回升至 `88.4`、`Tensor G5` 由 `84.9` 回升至 `87.4`）。
11. **排行榜與 HTML 跳脫不變量（Phase 2.1）**：`LeaderboardEntry` 必含 `durationMs`；`isStrictOfficialLeaderboardEntry()` 嚴格限定 `official_hidden + blind + 50% + 30000ms + isOfficialEligible`，預設檢視僅顯示正式榜且 `all` 分區正式榜優先。所有 `innerHTML` 欄位必經 `& < > " '` 完整跳脫；`sourceUrl` 必驗證 `https?:` 協定。
12. **GitHub Pages 部署踩坑（`base: './'`）**：
    - `input-switch-polyfill@1.12.0` 內部以 `fetch(import.meta.resolve('./input-switch-polyfill.css'))` 載入樣式，Vite 預設不打包；已於 `vite.config.ts` 新增 `emitSwitchPolyfillCss()` plugin 在 build 時輸出 `assets/input-switch-polyfill.css`，維持延遲載入且零 404。
    - `@container (width < 620px)` 堆疊表格規則必含 `table.data-table caption { display: block; }`，否則窄視窗下 `caption` 會被擠成垂直窄欄。
