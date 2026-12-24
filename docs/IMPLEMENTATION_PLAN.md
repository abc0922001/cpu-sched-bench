# `cpu-sched-bench` 分階段實作計畫

> **網頁主標題**：`cpu-sched-bench`（副標：`Mobile CPU Scheduling Arena`）  
> **Repository**：`https://github.com/abc0922001/cpu-sched-bench.git`  
> **定位聲明**：純前端、零後端的**行動裝置 CPU 調度演算法競技場**（非真實手機原廠韌體效能模擬器）。所有內建策略一律標示為風格近似（`Pixel 風格`、`WALT 風格`、`MediaTek 全大核 EAS 風格`、`Clutch 風格`），不宣稱等同原廠實作；所有晶片 OPP／功耗參數檔須標註**來源、查證日期、近似說明與信心等級**。  
> **嚴格純 CPU 範疇**：僅模擬 CPU 子系統（核心運算、叢集共享時脈 DVFS、切換延遲、跨叢集遷移成本、動態／溫度相依漏電功耗、CPU 熱力學與降頻）。完全不模擬 GPU、NPU、Modem、ISP、螢幕或 DRAM；`120fps`（`8.3333 ms`）嚴格代表 CPU 端 `UI → RenderThread` 的幀準備死線。  
> **技術棧**：Vite + TypeScript（`strict: true`）+ HTML5 Canvas 2D + Web Worker + Vitest，模擬核心與評分引擎零 DOM 相依，固定 Seed 確定性重播。`package.json` 的 `name` 設為 `cpu-sched-bench`。

---

## 0. 已拍板決策

1. **120fps 掉幀懲罰曲線（第 5.2 節）**：**已確認採用方案 A** 作為 Phase 1 預設（依四級負載校準膝點 $J_0(\text{tier})$ 的連續指數衰減 + 連續掉幀加重係數）；Phase 1 校準報告同步並列 **方案 B（全負載共用分段平滑曲線）** 對照數值供最終拍板。
2. **瀏覽器相容與 Polyfill 政策**：**已確認**。原生 `<dialog>`、`color-scheme`、`light-dark()`、`@container` 皆已達 Baseline Widely Available；對於 `command`/`commandfor`、`[popover]`、`<input type="checkbox" switch>` 等 Newly/Limited Available 特性，採**特徵偵測動態載入（僅在瀏覽器缺乏原生支援時才 `import()`）**，並記錄於 `AGENTS.md`。
3. **Volatile 指南排除說明（`canvas-html`）**：**已確認排除**。`expose-canvas-content-to-browser-features`（`canvas-html`）被 `modern-web-guidance` 標記為單一瀏覽器引擎 volatile 功能而封鎖，本計畫改採跨瀏覽器標準 `<figure>` + `<figcaption>` + 同步語意化摘要表／`aria-live` 輔助。若未來希望解鎖該指南，可由開發者自行執行 `npx modern-web-guidance@latest set-allow-volatile-features`。

---

## 1. `DESIGN.md` 修改差異摘要與字體載入策略

已完整檢視專案根目錄的 `DESIGN.md`（共 198 行，來源標記為 Retool `alpha` 版第三方分析，非官方文件）。動手撰寫任何 UI 程式碼前，將依下列差異就地改寫為 `cpu-sched-bench` 專屬設計規範：保留其「1px 細線平面階層、2px 微間距刻度、平實高密度工程工作台、無多餘陰影、俐落 `cubic-bezier(0.72, 0, 0.12, 1)` 動效」的結構骨幹，**100% 移除所有 Retool 品牌識別、深炭灰主導底色、藍色主色與 Saans 字體**，並融合 Anthropic 的暖象牙紙面與襯線標題氣質（維持高密度工具版面，不做成編輯式低密度頁面；不採用 Linear 近黑底配紫色）。

### 1.1 `DESIGN.md` 逐項覆寫對照表

| 欄位／章節（原檔行號） | 原 Retool 模板值（**全數移除**） | `cpu-sched-bench` 覆寫值（**強制套用**） | WCAG 2.1 實算對比驗證 |
| :--- | :--- | :--- | :--- |
| Frontmatter 元資料（L2–L5） | `name: Retool`、`description: "Build, deploy..."`、`sourceUrl: "https://www.retool.com"` | `name: cpu-sched-bench`、副標 `Mobile CPU Scheduling Arena`；新增 `derivedFrom` 註記僅借鑑第三方 Retool 分析之密度與細線結構，非官方文件、不含品牌資產 | 釐清來源界線 |
| 背景與表面色（L7–L15） | `background: "#151515"`、`surface: "#242424"`、`text-muted: "#151515"`（原檔與背景同色異常） | **淺色暖紙預設**：`--bg-page: #FAF8F2`、`--bg-surface: #F0EBDA`、`--bg-elevated: #FAF8F2`、`--bg-inset: #E6DFC9`<br>**深色次要切換（低飽和暖炭灰，禁近黑配紫）**：`--bg-page: #1D1C19`、`--bg-surface: #282621`、`--bg-inset: #211F1B` | 透過 `:root { color-scheme: light dark }` + `light-dark()` 統一定義 |
| 主色與強調色（L8, L9, L15） | `primary: "#518dd2"`、`on-primary: "#ffffff"`、`accent: "#433e38"` | `--accent-fill: #CDBB83`（**嚴格僅供填色、選取態底色與裝飾邊框，禁止作為文字色**）；表單原生控制項 `accent-color` 採深銅棕 `light-dark(#6E5D28, #CDBB83)` | `#232323` on `#CDBB83` = **8.26:1**（AAA）；`#1D1C19` on `#CDBB83` = **8.95:1**；`#6E5D28` on `#FAF8F2` = **6.07:1**；`#6E5D28` on `#F0EBDA` = **5.40:1**（避免 Safari/Android Chrome 淺色 `accent-color` 勾選符號對比不足） |
| 文字與邊框色（L11–L14） | `text: "#e9ebdf"`、`border: "#433e38"`（原檔對 `#151515` 僅 2.5:1） | Light：`--text-primary: #232323`、`--text-secondary: #665D41`、裝飾線 `#D8D0B8`、互動控制項邊框 `#7A7055`（背景面 `#857B5F`）、焦點環 `#1E4F7A`<br>Dark：`--text-primary: #EFECE4`、`--text-secondary: #B8AE94`、裝飾線 `#3D3A32`、互動控制項邊框 `#8A816B`、焦點環 `#74BDD9` | Light 主字 `14.80:1`（面 `13.17:1`）、次字 `6.17:1`（面 `5.49:1`）、互動邊框 `4.12:1`（bg `3.96:1`，達 WCAG 1.4.11 ≥ 3:1）、焦點環 `8.06:1`<br>Dark 主字 `14.43:1`（面 `12.80:1`）、次字 `7.72:1`（面 `6.85:1`）、互動邊框 `3.91:1` |
| 標題／內文／等寬字體（L17–L40） | `saansFont, saansFont Fallback`（display/heading `45px/300`、body `22px/380`）、系統預設 mono `12px` | • **標題**：`'STIX Two Text', 'Noto Serif TC', 'Songti TC', 'PMingLiU', Georgia, serif`（精實工具尺度 `24px`/`18px`/`15px`，weight `500–600`，行高 `1.15`）<br>• **內文**：`'Google Sans Flex', 'Noto Sans TC', 'PingFang TC', 'Microsoft JhengHei UI', system-ui, sans-serif`（`14px` 工具密度，`1.45` 行高）<br>• **數字與標籤**：`'Intel One Mono', ui-monospace, 'Cascadia Mono', Consolas, monospace` + **全面啟用 `font-variant-numeric: tabular-nums`** | 修正原檔 `22px` 行銷頁內文，落實高密度工具版面與防即時數據抖動 |
| 陰影、間距、圓角與斷點（L42–L61） | 保留 2px base scale 與 1px stroke 平面哲學，移除 `#e9eae7` 暗底描邊 | 保留 `base: 2px` 刻度與 `0px` / `4px` / `6px` / `8px` / `9999px` 緊湊圓角；`shadows` 改為暖紙 1px hairline stroke；新增 `@container` 元件斷點與 `prefers-reduced-motion: reduce` | 維持 Retool 工程密度但完全脫離 Retool 官網觀感 |
| 色覺友善圖表與狀態規範（新增章節） | 原檔僅於 L189 簡述不單靠紅綠 | 明定**非紅綠**三態視覺編碼（色階深淺 + 亮度 + 填紋 + 幾何標記 + 文字徽章）：<br>• `OK`（`≤ 8.333ms`）：`light-dark(#1D5C75, #74BDD9)` + 實心 + `●`<br>• `DROP-1`（`8.333–16.667ms`）：`light-dark(#8C5100, #E6AD47)` + 單斜紋 + `▲`<br>• `JANK`（`> 16.667ms`）：`light-dark(#9E3018, #F08A72)` + 交叉網紋 + `◆` | Light 對 `#FAF8F2`：`6.96:1` / `6.01:1` / `6.84:1`；對 `#F0EBDA`：`6.20:1` / `5.35:1` / `6.09:1`<br>Dark 對 `#282621`：`7.21:1` / `7.51:1` / `6.18:1` |
| 品牌與行銷元件（L63–L150） | 任何 Retool 文案、品牌色、marketing 元件 | **全數移除**；改寫為高密度工具元件規範：細線分隔控制列（`toolbar-strip`）、KPI 格（`metric-cell`）、核心狀態矩陣（`core-matrix`）、Canvas 儀表卡（`chart-panel`）、語意化比較／排行榜表（`data-table`） | 零 Retool 品牌資產殘留 |

### 1.2 字體載入與本機缺字備援策略

- **拉丁文與等寬數字（本地自託管，零斷網風險）**：經查證 Google Fonts 與 Fontsource 皆已正式上架此三套開源字體。透過 npm 安裝並**實測套件內實際匯出檔名，僅匯入必要 `latin` / `wght` 子集以控制打包體積**：
  - `@fontsource-variable/google-sans-flex`
  - `@fontsource-variable/stix-two-text`（若無 variable 版則退用 `@fontsource/stix-two-text`）
  - `@fontsource/intel-one-mono`
  由 Vite 打包進本機 `.woff2` 靜態資源；即時讀數、表格數字與英文技術術語在離線環境亦 100% 呈現。
- **正體中文 CJK（Google Fonts 動態分塊 + 台灣作業系統備援）**：因全量中文字型檔高達數十 MB，於 `index.html` 以 `<link rel="preconnect" href="https://fonts.googleapis.com">` 與 `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>` 載入 `Noto Sans TC` 與 `Noto Serif TC`（`display=swap`，自動按 `unicode-range` 切片下載）。若離線或封鎖外部連線，無縫退回台灣常見本機字體：
  - Sans 備援：`'PingFang TC', 'Microsoft JhengHei UI', 'Noto Sans CJK TC', 'Source Han Sans TC', sans-serif`
  - Serif 備援：`'Songti TC', 'Noto Serif CJK TC', 'PMingLiU', serif`
- **零 CLS 換字保護**：依 `visually-stable-font-fallbacks` 與 `visually-stable-mixed-fonts` 指南，對文字與混排數字區塊套用 `font-size-adjust: from-font`（並附 `@supports not (font-size-adjust: from-font)` 行高備援），搭配 `font-variant-numeric: tabular-nums`；嚴格遵守 `performance` 規則，**不對所有字體同時 preload、不對字體設 `fetchpriority="high"`**。

---

## 2. 系統架構與模組目錄結構

```mermaid
flowchart LR
  subgraph UI["Main Thread (UI + Canvas 2D)"]
    Ctrl["Control Bar / Native Dialog & Popover"]
    Store["ArenaStateStore (rAF Coalesced)"]
    Charts["Canvas 2D Renderers (ECG / Core Matrix / Thermal-Power)"]
    Board["Score Table & Phase 2 Arena/Leaderboard"]
  end

  subgraph Core["Pure TS Simulation Core (Zero DOM)"]
    Engine["SimulationEngine (1ms tick + Backward Euler Thermal)"]
    Filter["ObservationFilter (Blind / Omniscient Gate)"]
    Work["WorkloadGenerator (4 Tiers + Perturbation)"]
    SoCs["SoC Registry (Provenance + OPP + RC Model)"]
    Score["ScoringEngine (35/30/20/15 + Nonlinear Jank)"]
  end

  subgraph Workers["Web Workers"]
    BuiltInW["SimWorker (Phase 1 Built-in Execution)"]
    SandboxW["SandboxWorkerHost (Phase 2 Untrusted JS + Watchdog Terminate)"]
  end

  Ctrl --> Store
  Store <--> BuiltInW
  Store <--> SandboxW
  BuiltInW --> Engine
  SandboxW --> Engine
  Engine --> Filter
  Engine --> Work
  Engine --> SoCs
  Engine --> Score
  Store --> Charts
  Store --> Board
```

```text
cpu-sched-bench/
├── DESIGN.md                         # [Phase 1 先行] 覆寫後的專屬設計規範
├── AGENTS.md                         # [Phase 1] AI Agent 交接手冊（物理假設、校準決策、禁忌）
├── README.md                         # [Phase 1] 公開專案說明
├── index.html                        # 語意化骨架、color-scheme meta + 極簡防 FOUC inline script
├── package.json                      # name: "cpu-sched-bench" (Vite + TS strict + Vitest + Fontsource)
├── tsconfig.json                     # strict: true, noUncheckedIndexedAccess: true
├── vite.config.ts
├── vitest.config.ts
├── docs/
│   ├── IMPLEMENTATION_PLAN.md        # 本分階段實作計畫書
│   ├── PHASE1_CALIBRATION_REPORT.md  # [Phase 1 校準閘門輸出] 72 組基準跑分與指標相關性報告
│   └── LLM_SCHEDULER_PROMPT.md       # [Phase 2] LLM 標準化出題提示詞（通用 + 單晶片特化）
├── scripts/
│   └── run-calibration.ts            # [Phase 1] 無頭批次跑分與相關性計算腳本
├── src/
│   ├── main.ts                       # 進入點 + 特徵偵測條件載入 polyfill
│   ├── styles/
│   │   ├── tokens.css                # 對應 DESIGN.md 的 light-dark() / color-scheme 設計變數
│   │   ├── base.css                  # 字體、tabular-nums、skip-link、focus-visible、forced-colors
│   │   ├── layout.css                # 細線網格、@container 響應式面板、content-visibility
│   │   └── components.css            # 原生 <dialog>、[popover]、switch、accent-color、語意表格
│   ├── sim/                          # 【純 TS，零 DOM / Web API 相依】
│   │   ├── types.ts                  # 核心資料介面契約
│   │   ├── prng.ts                   # 確定性 PRNG（Xoshiro128** + FNV-1a 字串種子雜湊）
│   │   ├── thermal.ts                # 二階 RC 集總熱網路（隱式 Backward Euler）+ 溫度相依漏電 + 降頻
│   │   ├── dvfs.ts                   # 叢集共享時脈切換延遲、OPP 查表、跨叢集遷移成本
│   │   ├── observation-filter.ts     # Blind / Omniscient 白名單結構隔離過濾器
│   │   └── engine.ts                 # 1ms 離散時間模擬迴圈
│   ├── socs/
│   │   ├── registry.ts               # SoC 註冊表與來源標註驗證器
│   │   ├── tensor-g5.ts              # [Phase 1] Google Tensor G5 (1+5+2)
│   │   ├── snapdragon-8s-gen3.ts     # [Phase 1] Qualcomm Snapdragon 8s Gen 3 (1+4+3)
│   │   ├── apple-a20-pro.ts          # [Phase 1] Apple A20 Pro (2+4, WMCM)
│   │   ├── snapdragon-8s-gen4.ts     # [Phase 2] Qualcomm Snapdragon 8s Gen 4
│   │   ├── snapdragon-8-elite.ts     # [Phase 2] Qualcomm Snapdragon 8 Elite (2+6 Oryon)
│   │   ├── snapdragon-8-elite-gen5.ts# [Phase 2] Qualcomm Snapdragon 8 Elite Gen 5 (2+6 Oryon Gen 3)
│   │   ├── dimensity-9400.ts         # [Phase 2] MediaTek Dimensity 9400 (1+3+4 全大核)
│   │   └── dimensity-9500.ts         # [Phase 2] MediaTek Dimensity 9500 (1+3+4 全大核)
│   ├── schedulers/
│   │   ├── types.ts                  # SchedulerPlugin 契約與註冊表
│   │   ├── performance.ts            # [Phase 1] 全核滿頻、大核優先
│   │   ├── powersave.ts              # [Phase 1] 鎖低頻、小核優先
│   │   ├── balanced.ts               # [Phase 1] 基本均衡與漸進調頻
│   │   ├── pixel-style.ts            # [Phase 1] Pixel 風格近似
│   │   ├── walt-style.ts             # [Phase 1] WALT 風格近似
│   │   ├── clutch-style.ts           # [Phase 1] Clutch 風格近似
│   │   └── mtk-all-big-eas-style.ts  # [Phase 2] MediaTek 全大核 EAS 風格近似
│   ├── workloads/
│   │   ├── types.ts
│   │   ├── generator.ts              # 四級負載（light / medium / heavy / extreme）
│   │   └── suites.ts                 # 公開開發 Seed + [Phase 2] 隱藏正式 Seed 與負載微擾
│   ├── scoring/
│   │   ├── metrics.ts                # 120fps 精確掉幀分級、MAD pacing、熱控與能耗積分
│   │   ├── formula.ts                # 去重 100 分制（35/30/20/15）與跨場景平滑阻尼
│   │   └── comparator.ts             # [Phase 2] 晶片硬體能力 vs 相對基準調度品質正規化
│   ├── workers/
│   │   ├── sim.worker.ts             # [Phase 1] 背景模擬 Worker（確保主執行緒低 INP）
│   │   ├── sandbox-host.ts           # [Phase 2] 自訂/LLM Worker 管理者（watchdog terminate + 重建）
│   │   └── sandbox-bootstrap.ts      # [Phase 2] 無網路硬隔離執行殼層與回傳值邊界鉗制
│   └── ui/
│       ├── state.ts                  # 狀態管理與 rAF 畫面合併節流
│       ├── controls.ts               # SoC/調度器/負載/Seed/盲測/散熱拉桿/倍速控制列
│       ├── dialogs.ts                # 原生 <dialog>（SoC 來源明細、Phase 2 程式碼沙盒與提示詞複製）
│       ├── canvas-ecg.ts             # Frame Time 心電圖（120fps 死線、非紅綠條紋＋標記）
│       ├── canvas-core-matrix.ts     # 核心狀態矩陣
│       ├── canvas-thermal-power.ts   # 熱控與功耗雙曲線
│       ├── score-panel.ts            # 即時 KPI、正式資格標示與基準跑分表
│       └── arena-phase2.ts           # [Phase 2] A/B 雙開競速、帕累托前緣散點圖、localStorage 排行榜
└── tests/
    ├── thermal.test.ts
    ├── determinism.test.ts
    ├── frame-drop.test.ts
    ├── observation-filter.test.ts
    ├── soc-provenance.test.ts
    ├── scoring.test.ts
    └── sandbox-worker.test.ts        # [Phase 2]
```

---

## 3. 核心資料介面契約 (`src/sim/types.ts`)

```ts
export type ConfidenceLevel = 'high' | 'medium' | 'low';
export type ObservationMode = 'blind' | 'omniscient';
export type WorkloadTier = 'light' | 'medium' | 'heavy' | 'extreme';
export type ClusterTier = 'prime' | 'big' | 'mid' | 'little';

export interface FieldProvenance {
  field: string;
  source: string;
  verifiedAt: string;           // ISO 日期，如 "2026-12-24"
  confidence: ConfidenceLevel;
  approximationNote: string;    // 明確說明公開資料或工程推估方式
}

export interface OppStep {
  freqMhz: number;
  voltageMv: number;
  dynamicPowerMw: number;       // 單核滿載動態功耗 (mW)
  capacity: number;             // 正規化算力 (1..1024, 近似 Linux EAS capacity)
}

export interface ClusterSpec {
  id: string;
  name: string;
  tier: ClusterTier;
  coreCount: number;
  archName: string;
  ipcFactor: number;            // 相對基準架構每週期有效算力係數
  opps: readonly OppStep[];     // 嚴格遞增排序
  idlePowerMw: number;          // 單核淺休眠待命功耗 (mW)
  leakageBaseMw: number;        // 25°C 標稱電壓下單核基準漏電功耗 (mW)
  dvfsTransitionUs: number;     // 叢集調頻延遲 (us)，期間算力折損
}

export interface ThermalNetworkSpec {
  tEnvDefaultC: number;         // 預設室溫 25°C
  cCoreJPerK: number;           // 裸晶熱容 C_core (J/K)
  cSkinJPerK: number;           // 均熱板／機身外殼熱容 C_skin (J/K)
  rCoreToSkinKPerW: number;     // 晶片→機身熱阻 R_cs (K/W)
  rSkinToEnvNomKPerW: number;   // 50% 標稱散熱下機身→環境熱阻 R_sa (K/W)
  leakageBetaPerK: number;      // 漏電溫度指數係數 β ≈ 0.032 K^-1
  tCoreSoftThrottleC: number;   // 裸晶軟降頻起點 (°C)
  tCoreHardThrottleC: number;   // 裸晶硬上限 (°C)
  tSkinSoftThrottleC: number;   // 機身表面軟降頻起點 (°C)
  tSkinHardThrottleC: number;   // 機身表面硬上限 (°C)
  minThrottleRatio: number;     // 最深降頻保底比例 (例如 0.25)
}

export interface SoCProfile {
  id: string;
  name: string;
  vendor: 'Google' | 'Qualcomm' | 'Apple' | 'MediaTek';
  processNode: string;
  architectureSummary: string;
  defaultSchedulerId: string;
  clusters: readonly ClusterSpec[];
  migrationCostUs: { intraCluster: number; interCluster: number };
  thermal: ThermalNetworkSpec;
  provenance: readonly FieldProvenance[];
}

/** 模擬器內部任務狀態（嚴禁直接暴露給盲測調度器） */
export interface InternalTaskState {
  id: number;
  kind: 'ui_frame' | 'render_frame' | 'interactive_burst' | 'io_worker' | 'bg_compute';
  priority: number;             // 0 (最高，前台幀) .. 100 (最低，背景壓測)
  arrivalMs: number;
  deadlineMs: number | null;    // 幀任務有嚴格 8.3333ms 死線
  totalWorkUnits: number;       // [機密] 總運算量
  remainingWorkUnits: number;   // [機密] 精確剩餘運算量
  executedWorkUnits: number;    // 已完成運算量（可由核心頻率估算，不洩漏剩餘量）
  runtimeMs: number;            // 累計已執行時間
  runnableMs: number;           // 累計等待+執行時間
  ewmaUtil: number;             // 指數滑動平均負載需求 (0..1024, 近似 PELT/WALT)
  recentWindowDemand: number;   // 近 16ms 視窗需求估算
  ioWaitRatio: number;          // 歷史 I/O 阻塞比例 (0..1)
  isFrameCritical: boolean;
  frameId: number | null;
  prevCoreId: number | null;
  assignedCoreId: number | null;
  state: 'runnable' | 'running' | 'blocked_io' | 'done';
}

/** 盲測觀測契約：白名單重建純物件，結構上不存在 remainingWorkUnits / totalWorkUnits */
export interface BlindTaskView {
  readonly id: number;
  readonly kind: InternalTaskState['kind'];
  readonly priority: number;
  readonly arrivalMs: number;
  readonly deadlineMs: number | null;
  readonly runtimeMs: number;
  readonly runnableMs: number;
  readonly ewmaUtil: number;
  readonly recentWindowDemand: number;
  readonly ioWaitRatio: number;
  readonly isFrameCritical: boolean;
  readonly frameId: number | null;
  readonly prevCoreId: number | null;
  readonly state: 'runnable' | 'running';
}

/** 全知模式才額外附加精確剩餘運算量（僅供研究對照，排除於正式盲測評分） */
export interface OmniscientTaskView extends BlindTaskView {
  readonly totalWorkUnits: number;
  readonly remainingWorkUnits: number;
}

export interface SchedulerObservation {
  readonly timeMs: number;
  readonly tickMs: number;
  readonly mode: ObservationMode;
  readonly clusters: readonly {
    readonly id: string;
    readonly tier: ClusterTier;
    readonly currentFreqMhz: number;
    readonly maxAllowedFreqMhz: number; // 已受硬體熱降頻鉗制
    readonly oppsMhz: readonly number[];
  }[];
  readonly cores: readonly {
    readonly coreId: number;
    readonly clusterId: string;
    readonly tier: ClusterTier;
    readonly activeTaskId: number | null;
    readonly utilization: number;
  }[];
  readonly thermal: {
    readonly tCoreC: number;
    readonly tSkinC: number;
    readonly thermalHeadroom: number; // 0.0 (已達上限) .. 1.0 (無熱壓)
    readonly thermalCapRatio: number; // minThrottleRatio .. 1.0
  };
  readonly tasks: readonly (BlindTaskView | OmniscientTaskView)[];
}

export interface SchedulerDecision {
  readonly coreAssignments: Readonly<Record<number, number | null>>;
  readonly clusterFreqMhz: Readonly<Record<string, number>>;
}

export interface SchedulerPlugin {
  readonly id: string;
  readonly name: string;
  readonly styleDisclaimer: string; // 明確標示「風格近似，非原廠韌體」
  reset?(soc: SoCProfile): void;
  decide(obs: SchedulerObservation): SchedulerDecision;
}
```

### `ObservationFilter` 白名單防洩密保證與契約邊界

- 在 `mode === 'blind'` 時，`ObservationFilter` 逐欄建立**全新純物件** `BlindTaskView`，只拷貝白名單欄位，**絕不使用 `delete` 或物件展開 `...task`**，確保 `remainingWorkUnits`、`totalWorkUnits` 及任何未公開的內部排程器提示都不存在於物件自有屬性或原型鏈上。
- **`BlindTaskView.ioWaitRatio` 歷史計算規定**：必須僅由任務已發生的歷史執行統計（`observedIoBlockedMs / Math.max(1, observedIoBlockedMs + runtimeMs)`）推算，絕不得讀取負載產生器的未來設定或阻塞機率。
- **`coreAssignments` 衝突／漏填確定性規則**：同一 `taskId` 被指派至多個核心時，以最小 `coreId` 勝出，其餘核心改為 `null` 並累計 `decisionViolations`；指派不存在或非 `runnable`/`running` 狀態任務時忽略並計違規；漏填的 `coreId` 該 tick 視為閒置（`null`）；漏填的 `clusterId` 頻率維持現行頻率並受硬體 `maxAllowedFreqMhz` 鉗制。
- **運行中 `SET_COOLING` 訊息契約**：運行中調整散熱拉桿只更新 `coolingStrength`（不重置模擬時間、任務佇列或溫度狀態）；一旦曾觸及 `0%`、`100%` 或偏離標稱 `50%`，永久鎖定該次執行的 `isOfficialEligible = false`（另記錄 `touchedExtremeCooling`）。
- **亞毫秒完成時間精度（`SimulationEngine`）**：1ms 熱／排程主迴圈內加入**步內連續時間插值**。前景幀到達時間對齊精確 `k × (1000/120) ms` VSync 事件；同 tick 內若 `ui_frame` 於 `tFinish < tickEnd` 完成，立即解鎖對應 `render_frame`（`arrivalMs = tFinish`）並於同一核心剩餘步內時間 `[tFinish, tickEnd)` 接續執行，確保最終 `frameTimeMs` 能真實區分 `8.3ms` 與 `8.5ms`。
- `tests/observation-filter.test.ts` 將執行深度遞迴鍵名掃描，斷言盲測輸出中絕不含 `remainingWorkUnits`、`totalWorkUnits`、`trueBurst` 等機密鍵；全知模式則正確包含上述欄位。

---

## 4. 熱網路、漏電假設與 3 顆 Phase 1 SoC 參數

### 4.1 二階 RC 集總熱網路與漏電模型 (`src/sim/thermal.ts`)

系統狀態為兩個溫度節點：晶片裸晶溫度 $T_{\text{core}}$ 與機身／均熱板溫度 $T_{\text{skin}}$，預設室溫 $T_{\text{env}} = 25^\circ\text{C}$：

$$
C_{\text{core}}\frac{dT_{\text{core}}}{dt} = P_{\text{total}}(t) - G_{cs}(T_{\text{core}} - T_{\text{skin}}), \qquad
C_{\text{skin}}\frac{dT_{\text{skin}}}{dt} = G_{cs}(T_{\text{core}} - T_{\text{skin}}) - G_{sa,\text{eff}}(s)(T_{\text{skin}} - T_{\text{env}})
$$

其中 $G_{cs} = 1/R_{cs}$，$G_{sa,\text{nom}} = 1/R_{sa,\text{nom}}$，散熱強度拉桿 $s = \text{coolingStrength}/100 \in [0, 1]$：

- **`s === 0`（0% 絕熱，沙盒專用）**：強制 $G_{sa,\text{eff}} = 0$，系統總熱能 $Q(t) = C_{\text{core}}(T_{\text{core}} - T_{\text{env}}) + C_{\text{skin}}(T_{\text{skin}} - T_{\text{env}})$ 嚴格單調不減（只要 $P_{\text{total}} \ge 0$ 絕不降溫），停載後僅在裸晶與機身間趨於熱平衡 $T_{\text{eq}} > T_{\text{env}}$ 且永不回冷。
- **`s === 1`（100% 恆溫，沙盒專用）**：當散熱設定為整數極值 `100%` 時，直接走恆溫解析分支，鎖定 $T_{\text{core}} \equiv T_{\text{env}}$、$T_{\text{skin}} \equiv T_{\text{env}}$、`thermalCapRatio === 1.0`、`thermalHeadroom === 1.0`（零降頻）。
- **`0 < s < 1`**：連續導熱 $G_{sa,\text{eff}}(s) = G_{sa,\text{nom}} \cdot \frac{s}{1 - s}$，於 **`s = 0.50`（50% 標稱手機被動散熱，正式評測鎖定值）** 精確等於 $1.0 \times G_{sa,\text{nom}}$；$s \in (0.5, 1)$ 對應高階均熱板／主動製冷背夾。
- **`C_skin` 熱容時間尺度近似假設**：在 30 秒標準跑分長度下，`C_skin` 代表**局部均熱板／中框等效熱容**（約 `4.5–6.8 J/K`，非整支手機長時間穩態熱容），確保 `heavy` / `extreme` 負載於 30 秒內能真實觀測到 `T_skin` 爬升與軟降頻轉折，並於各 SoC 的 `provenance` 中明註此近似假設。
- **正式評分排除**：只要執行期間任一時刻觸及 `0%` 或 `100%`（或於非鎖定環境變更散熱拉桿），標記 `isOfficialEligible = false` 並於 UI 明確標示為「沙盒探索模式（不計入正式榜）」。
- **數值穩定性**：每個 $\Delta t = 1\text{ ms}$ 時步採用 **2×2 隱式 Backward Euler 解析解**（僅 6 次浮點運算），在任意 $s \in [0, 0.999]$ 下皆無條件 A-stable，絕不出現顯式 Euler 震盪或 `NaN`。
- **半隱式溫度相依漏電功耗**：使用**前一 tick 的 $T_{\text{core}}^{(n-1)}$** 計算該 tick 漏電功耗（半隱式解耦，避免每步非線性牛頓迭代）：
  $$P_{\text{leak},i} = P_{\text{leak0},c}\cdot \left(\frac{V_c}{V_{\text{nom},c}}\right)^{1.5}\cdot \exp\Big(\beta\cdot \min(T_{\text{core}}^{(n-1)}-25,\;95)\Big)$$
  取 $\beta = 0.032\text{ K}^{-1}$（約每升溫 $21.7^\circ\text{C}$ 漏電加倍，重現行動晶片積熱後的正回饋雪崩效應）。
- **雙門檻硬體保護降頻**：同時依 $T_{\text{core}}$（軟起點約 78°C / 硬上限約 95°C）與 $T_{\text{skin}}$（軟起點約 41°C / 硬上限約 46°C）線性插值取較嚴格者計算 `thermalCapRatio` $\in [0.25, 1.0]$：
  - $\text{cap}_{\text{core}} = \text{clamp}\left(1 - \frac{T_{\text{core}} - T_{\text{core,soft}}}{T_{\text{core,hard}} - T_{\text{core,soft}}}\cdot(1 - r_{\min}),\; r_{\min},\; 1\right)$
  - $\text{cap}_{\text{skin}} = \text{clamp}\left(1 - \frac{T_{\text{skin}} - T_{\text{skin,soft}}}{T_{\text{skin,hard}} - T_{\text{skin,soft}}}\cdot(1 - r_{\min}),\; r_{\min},\; 1\right)$
  - 硬體層強制將各叢集實際執行頻率上限鉗制在 `maxOppFreq * thermalCapRatio` 內最接近的合法 OPP，並將 `thermalHeadroom` 暴露給調度器。

### 4.2 Phase 1 三顆代表性 SoC 公開參數與誠實標註（查證日期：`2026-12-24`）

> `FieldProvenance` 信心分級紀律：**僅在具有確切公開來源 URL 時標記 `confidence: 'high'`**；其餘二級引用、未公開 OPP／功耗與工程等效推估（含局部均熱板／中框 `C_skin`）一律如實標註 `'medium'` 或 `'low'`。

| SoC（Phase 1） | 代表架構定位 | 預設綁定風格 | 公開查證核心拓撲（具 URL 者 `high`，否則 `medium`） | 近似推估欄位（`medium`/`low` 信心，逐欄寫入 `provenance`） |
| :--- | :--- | :--- | :--- | :--- |
| **Google Tensor G5** | 大小核三叢集（Pixel 10） | `Pixel 風格` | **1+5+2（8 核）**：1× Cortex-X4 @ `3.78 GHz` + 5× Cortex-A725 @ `3.05 GHz` + 2× Cortex-A520 @ `2.25 GHz`（來源：NotebookCheck / Jon Peddie） | OPP 電壓／頻率階梯（每叢集 6–8 階）、mW 動態與漏電曲線、IPC 係數（X4: 1.00 / A725: 0.76 / A520: 0.34）、被動散熱 RC（$R_{sa} \approx 3.8\text{ K/W}$，約 5.5W 持續熱設計） |
| **Snapdragon 8s Gen 3** (`SM8635`) | 中階異質三叢集 | `WALT 風格` | **1+4+3（8 核）**：1× Cortex-X4 @ `3.00 GHz` + 4× Cortex-A720 @ `2.80 GHz` + 3× Cortex-A520 @ `2.00 GHz`（來源：Qualcomm 官方 / GSMArena） | TSMC 4nm 製程 OPP 階梯與 mW 曲線（較 N3E 同頻動態功耗略高約 12%）、IPC 係數（X4: 0.98 / A720: 0.72 / A520: 0.32）、RC 熱參數（$R_{sa} \approx 3.5\text{ K/W}$，約 6.2W 持續熱設計） |
| **Apple A20 Pro** (`iPhone 18 Pro Max`) | 雙層高單核 P/E + WMCM 散熱 | `Clutch 風格` | **2+4（6 核，TSMC 2nm N2 + WMCM）**：2× Super/P 核 @ `4.93 GHz` + 4× E 核 @ `2.64 GHz`（來源：Apple / TechInsights / NanoReview） | Apple 未公開 DVFS 電壓功耗表（標 `low` 信心近似）；高單核 IPC（P 核: 1.38 / E 核: 0.62）；較低 $R_{cs}$ 與較大均熱板 $C_{\text{skin}}$ 反映 WMCM + 3× 均熱板散熱結構 |

*Phase 2 補齊的 5 顆 SoC 公開拓撲已一併查證備妥（將於 Phase 2 實作）：*
- `Snapdragon 8s Gen 4`（`SM8735`）：1× Cortex-X4 @ `3.21 GHz` + 3× A720 @ `3.00 GHz` + 2× A720 @ `2.80 GHz` + 2× A720 @ `2.02 GHz`
- `Snapdragon 8 Elite`（`SM8750`）：2× Oryon @ `4.32 GHz` + 6× Oryon @ `3.53 GHz`
- `Snapdragon 8 Elite Gen 5`（`SM8850`）：2× Oryon Gen 3 @ `4.60 GHz` + 6× Oryon Gen 3 @ `3.63 GHz`
- `Dimensity 9400`（全大核）：1× Cortex-X925 @ `3.63 GHz` + 3× Cortex-X4 @ `3.30 GHz` + 4× Cortex-A720 @ `2.40 GHz`
- `Dimensity 9500`（第三代全大核）：1× C1-Ultra @ `4.21 GHz` + 3× C1-Premium @ `3.50 GHz` + 4× C1-Pro @ `2.70 GHz`

---

## 5. 四級負載與 100 分制去重評分設計

### 5.1 四級負載 (`src/workloads/generator.ts`)

每級標準跑分模擬長度設為 **`30,000 ms`（30 秒模擬時間，30,000 ticks）**，足以呈現熱累積與軟降頻轉折，同時單輪無頭執行僅需數十毫秒：

| 負載等級 | 場景特徵 | CPU 端任務組合（純 CPU 範疇） | 檢驗重點 |
| :--- | :--- | :--- | :--- |
| **`light`（輕負載）** | 待機與間歇短突發 | 低頻觸控／滑動幀（間歇 120fps 短窗口 `2–4 ms` 工作量）+ 週期極小背景同步 | 小核駐留、快速降頻與待機漏電控制 |
| **`medium`（中負載）** | 多工與 I/O 交錯 | 持續 120fps `UI → RenderThread` 串行幀 + 2–4 條 I/O 阻塞交錯執行緒（解壓／解析） | 跨叢集遷移成本、I/O 喚醒延遲與能效甜蜜點 |
| **`heavy`（重負載）** | 持續幀渲染積熱 | 高運算量連續 120fps 渲染準備（偶發尖峰）+ 2 條持續中度輔助計算 | 熱餘量預判、避免滿頻撞牆觸發硬降頻雪崩 |
| **`extreme`（極限負載）** | 全核壓測競爭 CPU | 8–12 條背景滿載計算壓測執行緒**與前台 120fps 幀管線激烈搶核** | 嚴格優先級隔離（保護前台 120fps 死線）同時維持背景吞吐不完全餓死 |

### 5.2 去重 100 分制公式候選（權重嚴格 `35 + 30 + 20 + 15 = 100.0`）

| 維度（滿分） | 正交子指標分配 | 去重邏輯 |
| :--- | :--- | :--- |
| **流暢 Fluency (35.0)** | • 加權掉幀嚴重度 `S_jank` (**25.0**)<br>• 幀間隔穩定度 `S_pacing` (**10.0**) | 不重複計 `dropRate` + `p99` + `max`；`S_jank` 只看超過 `8.3333 ms` 的嚴重度與連續掉幀，`S_pacing` 以相鄰幀耗時差值的中位絕對偏差 $\text{MAD}(\Delta ft)$ 衡量未掉幀時的節奏抖動。 |
| **溫控 Thermal (30.0)** | • 溫升越界積分 `S_excursion` (**18.0**)<br>• 降頻控制穩定度 `S_throttle` (**12.0**) | 不重複計均溫 + 峰值溫 + 降頻佔比；`S_excursion` 積分超出舒適／軟門檻（$T_{\text{skin}}>38^\circ\text{C}$、$T_{\text{core}}>75^\circ\text{C}$）的熱負荷，`S_throttle` 單獨量測被迫降頻缺口 $\overline{1-\text{thermalCapRatio}}$。 |
| **省電 Efficiency (20.0)** | • 單位有效算力能耗 `S_energy_per_work` (**14.0**)<br>• 空載／高頻浪費率 `S_idle_waste` (**6.0**) | 不同時計總耗電與平均功率（固定時長線性等價）；以 `mJ / workUnit` 相對該 SoC 理論最佳能效點計分，封堵「擺爛不做事換省電」漏洞；`S_idle_waste` 單獨懲罰輕載仍鎖高頻的空轉浪費。 |
| **速度 Speed (15.0)** | • 非幀互動突發 p90 延遲 `S_burst_lat` (**9.0**)<br>• 背景任務相對吞吐 `S_bg_tput` (**6.0**) | 完全不含前台幀時間，避免與流暢重複計分。 |

#### 精確 120fps 掉幀判定與平滑懲罰曲線

- 單幀掉幀階數（$T_{\text{vsync}} = 1000/120 \approx 8.333333\text{ ms}$，容差 $\epsilon = 10^{-6}\text{ ms}$）：
  $$d_k = \begin{cases} 0 & ft_k \le T_{\text{vsync}} + \epsilon \\ \lceil (ft_k - \epsilon) / T_{\text{vsync}} \rceil - 1 & ft_k > T_{\text{vsync}} + \epsilon \end{cases}$$
  邊界驗證：`8.3 ms → 0`（正常）、`8.5 ms → 1`（掉 1 幀）、`17.0 ms → 2`（掉 2 幀）。
- **模擬結束未完成幀結算規則**：若在途幀於模擬結束時 `durationMs - arrivalMs > T_vsync + EPS`，以 `durationMs - arrivalMs` 結算並計入掉幀統計；若 `<= T_vsync + EPS`（末尾剛抵達尚未到期）則排除於分母。
- **空子指標集合權重處理**：單一維度內若某子指標樣本數為 0，將其權重按比例重分配給同維度有效子指標；若整維度皆無樣本，則給予中性滿分並於 `sampleCounts` 明記。
- 連續掉幀加重：當連續掉幀長度 $\text{streak}_k \ge 1$ 時，$w_k = d_k^{1.35}\cdot (1 + 0.35\cdot \min(\text{streak}_k - 1,\; 4))$，平均掉幀密度 $J = \frac{1}{N}\sum_{k=1}^{N} w_k$。
- **方案 A（預設推薦：依負載分級平滑曲線）**：設定膝點 $J_0 = \{\text{light}: 0.008,\; \text{medium}: 0.015,\; \text{heavy}: 0.035,\; \text{extreme}: 0.060\}$，
  $$S_{\text{jank}} = 25\cdot \exp\!\left(-(J / J_0(\text{tier}))^{1.15}\right)$$
  在輕中負載嚴格要求低掉幀，在重／極限負載仍保留區分度而非集體歸零。
- **方案 B（備選：全負載共用分段平滑）**：統一 $J_0 = 0.020$，於 $J > 0.05$ 後轉為對數長尾平滑衰減。

#### 跨場景平滑阻尼（取代硬寫死 69 / 79 鎖分）

- **適用範圍**：**只套用於跨四級場景彙總分，絕不套用於單一極限場景**。
- **核心支柱否決權不對等**：僅高權重的 **流暢（35 分）** 與 **溫控（30 分）** 具阻尼權重；低權重的 **速度（15 分）不具同等否決權**。
- **連續平滑阻尼公式**（保留嚴格單調遞增，無死板上限平台）：
  設跨場景平均流暢達成率 $r_F = \bar{S}_F/35$、溫控達成率 $r_T = \bar{S}_T/30$：
  $$M_{\text{bal}} = \text{damp}(r_F,\tau_F,\alpha_F)\cdot \text{damp}(r_T,\tau_T,\alpha_T), \qquad \text{damp}(r,\tau,\alpha) = \begin{cases} 1 & r \ge \tau \\ 1 - \alpha\left(\frac{\tau - r}{\tau}\right)^{1.6} & r < \tau \end{cases}$$
  確切 $(\tau_F, \tau_T, \alpha_F, \alpha_T, J_0)$ 將於 **Phase 1 校準閘門** 依 72 組實跑報告微調並請您確認。

---

## 6. `modern-web-guidance` 合規規劃對照

| 領域 | 擷取指南 ID | 本專案具體落地方式與 Fallback |
| :--- | :--- | :--- |
| **對話框與彈出層** | `dialog`、`declarative-dialog-popover-control` | SoC 來源細節、說明與 Phase 2 程式碼沙盒使用原生 `<dialog>` + `command="show-modal"` / `commandfor` + `closedby="any"`（不手寫 `role="dialog"` / `aria-modal` / focus trap）；快速設定與詞彙解釋用 `[popover]`。套用 `dialog:modal` 與 `dialog::backdrop` 的 `overscroll-behavior: contain` 防止背景捲動；僅在特徵偵測缺失時動態 `import('invokers-polyfill')` / `@oddbird/popover-polyfill`，並附 `closedBy` pointer 位置 fallback。 |
| **淺／深色主題** | `dark-mode`、`dark-mode-toggle`、`color` | `<meta name="color-scheme" content="light dark">` 配緊接其後的極簡內聯防 FOUC 腳本（**無 `localStorage` 紀錄時預設將 `content` 設為 `light`，確保初次開啟為 `#FAF8F2` 暖紙底**；手動切換後才設 `dark` 或 `light dark`），`:root` 保持 `color-scheme: light dark` 並以 `:root:has(> head > meta[name="color-scheme"][content="..."])` 映射手動覆寫；`light-dark()` 搭配 `@media (prefers-color-scheme: dark)` 備援；`@media (forced-colors: active)` 保留系統邊框與文字對比；嚴禁單靠顏色區分狀態（**ECG 窄柱頂部必繪清晰幾何標記 `▲` / `◆` 並附圖例**）。 |
| **容器響應式版面** | `size-aware-styling`、`responsive-table` | 儀表卡與排行榜容器設 `container-type: inline-size` + `@container` 斷點（不依賴 viewport 猜測側欄寬度）；評分與排行榜表採語意化 `<table>` + `<caption>` + `scope="col"/"row"` + sticky 表頭 + 窄容器卡片化堆疊，外層附 `tabindex="0" role="region"` 支援純鍵盤捲動。 |
| **語意化表單與開關** | `brand-consistent-forms`、`switch` | 盲測／全知切換採 `<input type="checkbox" switch>`（特徵偵測 `!('switch' in HTMLInputElement.prototype)` 時條件載入 `input-switch-polyfill`）；散熱強度拉桿採原生 `<input type="range">` + `<output>` 關聯顯示，搭配高對比 `accent-color: light-dark(#6E5D28, #CDBB83)`（避開 Safari/Android Chrome 淺色勾選對比缺陷）與 `@supports not (accent-color: ...)` 樣式備援；所有控制項皆有明確 `<label for>`。 |
| **低 INP 與零 CLS** | `performance`、`interactions-in-complex-layouts`、`break-up-long-tasks`、`visually-stable-font-fallbacks`、`visually-stable-mixed-fonts` | 模擬運算全部移入 Web Worker（遵守 50ms/250ms 準則）；主執行緒僅做 `requestAnimationFrame` 合併重繪 Canvas 與固定高度區域 DOM 更新；大型次要區段套用 `content-visibility: auto` + `contain-intrinsic-size`（並附 `@supports not` 退回 `contain: layout style paint`）；文字套用 `font-size-adjust: from-font` + `tabular-nums`。 |
| **無障礙與 Canvas 替代** | `accessibility`（不採 volatile `canvas-html`） | 單一 `<main>` + `<header>` + `<aside>` + `<footer>` 地標、skip link、嚴格 `h1`→`h2`→`h3` 階層、互動目標 ≥ 24×24 CSS px、`:focus-visible` 高對比 `outline`；每張 Canvas 圖表包在 `<figure>` 中，提供 `<figcaption>` 與即時同步的語意化數值摘要供螢幕閱讀器存取。 |

---

## 7. Phase 1 交付步驟與必過驗證（校準閘門）

### Step 1.1：`DESIGN.md` 先行改寫與專案初始化
- 就地改寫根目錄 `DESIGN.md`（保留來源註記，完整移除 Retool 品牌色／字體／行銷元件）。
- 建立 `package.json`（`name: "cpu-sched-bench"`）、`tsconfig.json`（`strict: true`、`noUncheckedIndexedAccess: true`）、`vite.config.ts`、`vitest.config.ts`、`index.html`。
- 安裝 Vite、TypeScript、Vitest、`@fontsource-variable/google-sans-flex`、`@fontsource-variable/stix-two-text`、`@fontsource/intel-one-mono` 與條件載入 polyfill（`invokers-polyfill`、`@oddbird/popover-polyfill`、`input-switch-polyfill`）。

### Step 1.2：純 TS 模擬核心
- 實作 `src/sim/{types,prng,thermal,dvfs,observation-filter,engine}.ts`（零 DOM 相依）。
- 1ms 離散時間模擬、二階 RC 隱式 Backward Euler 熱網路、溫度相依漏電、0% 絕熱／100% 恆溫即時拉桿控制、跨叢集遷移延遲、`ObservationFilter` 白名單零洩密隔離。

### Step 1.3：3 顆代表性 SoC 與 6 組調度器
- 實作 `src/socs/{registry,tensor-g5,snapdragon-8s-gen3,apple-a20-pro}.ts`（逐欄附 `provenance` 來源、查證日期 `2026-12-24`、信心等級與近似說明）。
- 實作 `src/schedulers/{types,performance,powersave,balanced,pixel-style,walt-style,clutch-style}.ts`（全數附 `styleDisclaimer`；切換 SoC 自動帶入對應風格並可手動覆寫）。

### Step 1.4：四級負載與 100 分制評分引擎
- 實作 `src/workloads/{types,generator,suites}.ts`。
- 實作 `src/scoring/{metrics,formula}.ts`（精確 120fps 掉幀判定、正交去重 4 維度評分 35/30/20/15、平滑懲罰曲線與正式評分資格旗標）。

### Step 1.5：最小可用即時 GUI + Web Worker
- 實作 `src/styles/{tokens,base,layout,components}.css`、`src/workers/sim.worker.ts`、`src/ui/{state,controls,dialogs,canvas-ecg,canvas-core-matrix,canvas-thermal-power,score-panel}.ts`。
- 功能：SoC／調度器／負載／Seed 切換、盲測 switch、即時散熱拉桿（0%–100%，0%/100% 顯示沙盒提示）、倍速播放（0.25× / 1× / 4× / 16× / 全速跑分）、Frame Time 心電圖、核心狀態矩陣、熱控功耗雙曲線、SoC 來源明細原生 `<dialog>`、基準跑分明細表。

### Step 1.6：Phase 1 測試、視覺自檢與校準閘門（暫停點）
- **自動化指令必過**：
  ```powershell
  npx tsc --noEmit
  npm test
  npm run build
  ```
- **Vitest 必過斷言**：
  1. `tests/thermal.test.ts`：`0%` 絕熱總儲熱能 $Q(t)$ 嚴格單調不減且停載不降溫；`100%` 恆溫 $T_{\text{core}} \equiv T_{\text{skin}} \equiv T_{\text{env}}$ 且 `thermalCapRatio === 1.0` 零降頻；高導熱率（99%）無震盪／無 `NaN`；漏電功耗隨溫度嚴格遞增。
  2. `tests/determinism.test.ts`：同 `(socId, schedulerId, workloadTier, seed, observationMode, coolingStrength)` 重複執行位元級完全一致。
  3. `tests/frame-drop.test.ts`：`8.3 ms → 0`、`8.5 ms → 1`、`17.0 ms → 2` 掉幀邊界精確判定，且連續掉幀懲罰嚴格大於離散同數量掉幀。
  4. `tests/observation-filter.test.ts`：盲測模式深度鍵名與原型鏈掃描零洩密（不含 `remainingWorkUnits`、`totalWorkUnits` 等）；全知模式正確包含上述欄位。
  5. `tests/soc-provenance.test.ts`：3 顆 SoC 的 OPP 單調遞增、算力與功耗合法、每顆皆含完整非空 `provenance`（來源／日期／信心等級／近似說明）。
  6. `tests/scoring.test.ts`：四維權重嚴格相加等於 `100.0`；`coolingStrength` 為 `0` 或 `100` 時 `isOfficialEligible === false`；各維度分數嚴格落在 `[0, maxWeight]` 且對劣化單調遞減。
- **設計、標準與實機視覺自檢**：
  - 確認已更新 `DESIGN.md` 且無殘留 Retool 品牌色（`#518dd2`、`#151515`、`#242424`、`#433e38`）／字體（`Saans`、`Px Grotesk`）／資產；確認 WCAG AA 對比度、`tabular-nums` 與非紅綠斜紋／標記落實；附 `modern-web-guidance` 合規自檢摘要。
  - 實際啟動開發伺服器並以瀏覽器渲染擷圖（桌面與較窄寬度），目視確認淺色／深色模式、`<dialog>` 與即時圖表無破版與截斷。
- **校準報告輸出與暫停確認**：
  - 執行 `scripts/run-calibration.ts` 產出 `docs/PHASE1_CALIBRATION_REPORT.md`（6 調度器 × 3 SoC × 4 負載 = 72 組分數分佈、物理曲線摘要、子指標相關係數矩陣、維度下限 $(\tau_F, \tau_T, \alpha_F, \alpha_T)$ 與掉幀膝點 $J_0$ 校準建議），**暫停等待使用者確認後再推進 Phase 2**。
  - 同步撰寫 `AGENTS.md`（AI Agent 交接手冊）與 `README.md`（公開使用說明）。

---

## 8. Phase 2 規劃藍圖（待 Phase 1 校準閘門確認後執行）

### 8.1 補齊 5 顆 SoC（共 8 顆）與跨晶片公平比較
- 新增 `Snapdragon 8s Gen 4`、`Snapdragon 8 Elite`、`Snapdragon 8 Elite Gen 5`、`Dimensity 9400`、`Dimensity 9500`（全部附來源與信心等級標註）。
- 新增 `MediaTek 全大核 EAS 風格` 調度器（無小核架構下依能效邊際成本 $\Delta P / \Delta \text{cap}$ 選核與降頻）。
- `src/scoring/comparator.ts`：跨 SoC 比較同時呈現「晶片硬體能力絕對分」與「相對於該晶片基準的調度品質分（`Δ vs. Baseline`）」。

### 8.2 隔離沙盒 Worker 與無窮迴圈強制終止／重建流程

```mermaid
sequenceDiagram
  participant UI as Main Thread (SandboxWorkerHost)
  participant W as Isolated Blob Worker
  UI->>W: INIT(soc, userCodeString)
  W->>W: Shadow fetch/XHR/WS/importScripts/IDB/caches/BroadcastChannel
  W-->>UI: READY(codeHash)
  loop Every batch (e.g. 10 ticks)
    UI->>W: RUN_BATCH(observations[]) + Start Watchdog (50ms)
    alt Normal completion
      W-->>UI: DECISIONS(validated & clamped)
      UI->>UI: Clear Watchdog
    else Sync infinite loop / hang (e.g. while(true){})
      UI->>W: Watchdog fires -> worker.terminate()
      UI->>UI: Mark run TIMEOUT_TERMINATED & record lastTick
      UI->>W: Spawn fresh clean Worker on next run
    end
  end
```

- 雙重邊界驗證（Worker 端與 Host 端驗證 `coreId`、NaN、超限頻率自動鉗制並累計違規次數）。
- 以 `crypto.subtle.digest('SHA-256', normalizedCode)` 計算不可否認的 `codeHash`。
- **CSP 與威脅模型邊界說明**：本 Web Worker 沙盒之設計目標為「**防誤觸 API 汙染與同步無窮迴圈強制終止（不卡死主畫面）**」，**並非瀏覽器級惡意代碼安全沙盒**。若未來需對完全不可信第三方程式碼進行強隔離，須額外搭配跨來源 `<iframe sandbox="allow-scripts">` 與嚴格 CSP（`connect-src 'none'`）。

### 8.3 防作弊正式評測與 LLM 出題提示詞
- 產出 `docs/LLM_SCHEDULER_PROMPT.md`（含 `promptVersion`，涵蓋「通用跨 SoC 挑戰」與「單一 SoC 特化挑戰」），並於 UI 原生 `<dialog>` 提供一鍵複製與預覽。
- 區分「公開開發 Seed（`dev-01`..`dev-04`，可自由切換盲測與散熱）」與「**正式隱藏評測 Seed ＋ 負載參數微擾**（鎖定 `observationMode = 'blind'`、`coolingStrength = 50`，確定性微擾突發到達間隔 $\pm 10\%$、任務運算量變異 $\pm 8\%$、背景執行緒數 $\pm 1$、初始室溫 $T_{\text{env}} \in [23, 27]^\circ\text{C}$）」，防止對固定題目時間點過擬合。

### 8.4 排行榜與進階介面
- A/B 雙開同場競速（同一 `(SoC, Workload, Seed)` 同步步進與差值比較）。
- Canvas 2D 帕累托前緣散點圖（流暢度 vs. 溫控／省電）。
- `localStorage` 排行榜（JSON 匯出／匯入與 schema 驗證），每筆紀錄強制包含 `simVersion`、`promptVersion`、`codeHash`、`observationMode`、`coolingStrength` 與完整測試設定。
