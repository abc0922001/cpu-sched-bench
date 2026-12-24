# cpu-sched-bench

行動裝置純 CPU 調度演算法競技場（Mobile CPU Scheduling Arena）— 純前端、零後端的確定性模擬與可視化比較工具。

## 核心特色（Phase 1）
- **嚴格純 CPU 範疇**：模擬叢集共享時脈 DVFS、切換延遲、跨核心／跨叢集遷移成本、半隱式溫度相依漏電、二階 RC 集總熱網路（隱式 Backward Euler）與硬體雙門檻降頻。
- **確定性與亞毫秒精度**：固定 Seed（Xoshiro128**）可位元級重播；1ms 主迴圈內建步內連續時間插值與同 tick `UI → RenderThread` 串接，精確區分 `8.3 ms` 與 `8.5 ms` 的 120fps 死線。
- **誠實參數標註**：內建 `Google Tensor G5`、`Qualcomm Snapdragon 8s Gen 3` 與 `Apple A20 Pro` 三顆代表性 SoC，所有欄位皆附來源、查證日期、信心等級與近似說明；所有風格調度器（`Pixel 風格`、`WALT 風格`、`Clutch 風格`）皆標註為概念近似，非原廠韌體。
- **沙盒與盲測隔離**：提供 `0%`（絕熱）至 `100%`（恆溫）即時散熱強度拉桿（運行中調整不重置模擬；`0%`／`100%` 僅供沙盒並排除於正式評分），並透過白名單 `ObservationFilter` 支援盲測／全知視角切換。
- **去重 100 分制評分**：固定權重 **流暢 35 / 溫控 30 / 省電 20 / 速度 15**，搭配色覺友善非紅綠 Canvas 2D 圖表。

## 開發與驗證指令

```powershell
npm install
npm run dev
npx tsc --noEmit
npm test
npm run build
npm run calibrate
```
