# cpu-sched-bench

行動裝置純 CPU 調度演算法競技場（Mobile CPU Scheduling Arena）— 純前端、零後端的確定性模擬與可視化比較工具。

## 核心特色（Phase 2 完整競技場）
- **嚴格純 CPU 範疇**：模擬叢集共享時脈 DVFS、切換延遲、跨核心／跨叢集遷移成本、半隱式溫度相依漏電、二階 RC 集總熱網路（隱式 Backward Euler）與硬體雙門檻降頻。
- **8 顆多元架構代表 SoC**：`Google Tensor G5`、`Snapdragon 8s Gen 3`、`Snapdragon 8s Gen 4`、`Snapdragon 8 Elite`、`Snapdragon 8 Elite Gen 5`、`Dimensity 9400`、`Dimensity 9500` 與 `Apple A20 Pro`；全部附來源、查證日期、信心等級與近似說明。
- **7 組基準與風格近似調度器**：`Performance`、`PowerSave`、`Balanced`、`Pixel 風格`、`WALT 風格`、`MediaTek 全大核 EAS 風格` 與 `Clutch 風格`（皆標註為概念近似，非原廠韌體）。
- **確定性與亞毫秒精度**：固定 Seed（Xoshiro128**）可位元級重播；1ms 主迴圈內建步內連續時間插值與同 tick `UI → RenderThread` 串接，精確區分 `8.3 ms` 與 `8.5 ms` 的 120fps 死線。
- **盲測與防過擬合評測**：區分「公開開發 Seed」與「正式隱藏微擾（`official_hidden`，強制鎖定 `blind` 與 `50%` 散熱，並套用到達間隔／運算量／背景執行緒／室溫微擾）」。
- **隔離沙盒與 LLM 提示詞**：內建 `docs/LLM_SCHEDULER_PROMPT.md` 一鍵複製對話框（通用跨 SoC 與單一 SoC 特化模板），並以獨立 Blob Web Worker 搭配 50ms watchdog（`worker.terminate()`）安全執行與評測自訂 JS 調度器。
  - *安全邊界聲明*：本沙盒僅旨在防誤觸 API 汙染與同步無窮迴圈強制終止，非瀏覽器級惡意代碼安全沙盒。
- **比較、視覺化與本機排行榜**：支援 A/B 四級同場競速、Canvas 2D 帕累托前緣散點圖、跨 8 顆 SoC 絕對分與 `Δ vs. Balanced` 比較，以及記錄 `simVersion`、`promptVersion`、`codeHash` 與環境設定的 `localStorage` 排行榜（JSON 匯出／匯入）。
- **去重 100 分制評分**：固定權重 **流暢 35 / 溫控 30 / 省電 20 / 速度 15**（方案 A），搭配色覺友善非紅綠圖表。

## 開發與驗證指令

```powershell
npm install
npm run dev
npx tsc --noEmit
npm test
npm run build
npm run calibrate
npm run summary:phase2
```
