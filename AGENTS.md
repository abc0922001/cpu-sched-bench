# AGENTS.md — `cpu-sched-bench` AI Agent 交接手冊

## 專案定位與邊界
- **純前端 CPU 調度演算法競技場**（Vite + TypeScript strict + Canvas 2D + Web Worker + Vitest），零後端。
- **嚴格純 CPU 範疇**：只模擬核心運算、叢集共享時脈 DVFS、遷移成本、溫度相依漏電與二階 RC 熱網路。絕不引入 GPU / NPU / Modem / ISP / DRAM 模型；`120fps`（`8.3333 ms`）僅代表 CPU 端 `UI → RenderThread` 幀準備死線。
- **誠實標註**：內建風格策略（`Pixel*` / `WALT*` / `Clutch*`）必須維持 `styleDisclaimer`；`FieldProvenance` **僅在具確切公開來源 URL 時才可標記 `confidence: 'high'`**，其餘如實標記 `medium` / `low`。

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
5. **Phase 2 沙盒邊界聲明**：未來 Blob Web Worker 沙盒僅旨在防誤觸 API 汙染與同步無窮迴圈強制終止（`worker.terminate()`），非瀏覽器級惡意代碼安全沙盒。
