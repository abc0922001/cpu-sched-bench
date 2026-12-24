---
version: "1.0.0"
name: cpu-sched-bench
subtitle: "Mobile CPU Scheduling Arena"
description: "High-density warm-paper engineering workbench for comparing mobile CPU scheduling algorithms, DVFS policies, thermal throttling, and 120fps frame preparation under deterministic workloads."
derivedFrom: "Structural density, hairline-grid elevation, and 2px micro-spacing adapted from a third-party Retool DESIGN.md analysis (non-official, zero brand assets, zero brand colors, zero original fonts retained)."
---

# `cpu-sched-bench` 設計規範

> 本規範為 `cpu-sched-bench` 專屬視覺系統，優先於原始模板。保留高密度工程工具的細線網格、平面階層與精準留白；融合暖象牙紙面與襯線標題氣質，但維持緊湊工具資訊密度（不做成編輯式低密度頁面，亦不採用近黑底配紫色）。

## 1. 主題與色彩系統

預設開啟**淺色暖紙主題**（初次載入無 `localStorage` 紀錄時 `<meta name="color-scheme">` 設為 `light`）。深色模式僅作為次要設定選項，維持低飽和暖炭灰路線（嚴禁近黑底配紫色）。

### 1.1 語意色彩 Token（`light-dark()`）

| Token | Light（預設暖紙） | Dark（次要暖炭灰） | 用途與 WCAG 2.1 對比驗證 |
| :--- | :--- | :--- | :--- |
| `--bg-page` | `#FAF8F2` | `#1D1C19` | 頁面畫布底色 |
| `--bg-surface` | `#F0EBDA` | `#282621` | 卡片、控制列與圖表面板底色 |
| `--bg-elevated` | `#FAF8F2` | `#302D27` | 對話框、浮層與表頭底色 |
| `--bg-inset` | `#E6DFC9` | `#211F1B` | 內嵌讀數格、圖表槽與滑桿軌道背景 |
| `--text-primary` | `#232323` | `#EFECE4` | 主要文字（Light 對頁面 `14.80:1`、對面板 `13.17:1`；Dark 對頁面 `14.43:1`、對面板 `12.80:1`） |
| `--text-secondary` | `#665D41` | `#B8AE94` | 標籤與次要說明（Light 對頁面 `6.17:1`、對面板 `5.49:1`；Dark 對頁面 `7.72:1`、對面板 `6.85:1`） |
| `--accent-fill` | `#CDBB83` | `#CDBB83` | **嚴格僅供填色、選取態底色與裝飾邊框；禁止直接當文字色**（上疊深色文字 `#232323` = `8.26:1` / `#1D1C19` = `8.95:1`） |
| `--accent-control` | `#6E5D28` | `#CDBB83` | 原生表單 `accent-color`（Light 對 `#FAF8F2` = `6.07:1`、對 `#F0EBDA` = `5.40:1`，避開淺色勾選符號對比不足） |
| `--hairline-deco` | `#D8D0B8` | `#3D3A32` | 純裝飾分隔線與圖表輔助網格 |
| `--hairline-ui` | `#7A7055` | `#8A816B` | 互動元件邊框（Light 對 `#F0EBDA` = `4.12:1`；Dark 對 `#282621` = `3.91:1`，符合 WCAG 1.4.11 >= `3:1`） |
| `--focus-ring` | `#1E4F7A` | `#74BDD9` | `:focus-visible` 3px 外框（Light 對 `#FAF8F2` = `8.06:1`） |

### 1.2 色覺友善圖表與狀態三態（嚴禁僅靠紅／綠區分）

| 狀態 | Light 色票 | Dark 色票 | 幾何標記 | 填紋／線型 | 文字徽章 | Light 對 `#F0EBDA` 對比 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 正常（`<= 8.333ms`） | `#1D5C75` | `#74BDD9` | `●`（實心圓） | 實心填充 | `OK` | `6.20:1`（Dark `7.21:1`） |
| 輕度掉幀（`8.333–16.667ms`） | `#8C5100` | `#E6AD47` | `▲`（實心三角） | 單斜紋（45 deg） | `DROP-1` | `5.35:1`（Dark `7.51:1`） |
| 嚴重卡頓（`> 16.667ms`） | `#9E3018` | `#F08A72` | `◆`（實心菱形） | 交叉網紋 | `JANK` | `6.09:1`（Dark `6.18:1`） |

**窄柱可讀性規定**：ECG 圖表柱寬小於 6px 無法辨識斜紋時，仍須於掉幀柱頂端繪製清晰幾何標記（`▲` / `◆`），並提供常駐圖例。

熱控與功耗雙曲線專用色：
- `T_core`（裸晶溫度）：`light-dark(#9E3018, #F08A72)` 實線
- `T_skin`（局部均熱板／中框溫度）：`light-dark(#8C5100, #E6AD47)` 長虛線
- `P_total`（總功耗 mW）：`light-dark(#1D5C75, #74BDD9)` 細實線＋半透明填色
- 軟／硬降頻門檻參考線：`light-dark(#665D41, #B8AE94)` 點線標示文字

## 2. 字體排版系統

| 角色 | `font-family` | 尺度與權重 | 行高 | 關鍵規則 |
| :--- | :--- | :--- | :--- | :--- |
| 標題（H1–H3） | `'STIX Two Text Variable', 'STIX Two Text', 'Noto Serif TC', 'Songti TC', 'PMingLiU', Georgia, serif` | H1 `24px / 600`、H2 `16px / 600`、H3 `14px / 600` | `1.15–1.25` | 緊湊工具尺度，呈現暖紙學術精密感 |
| 內文與控制項 | `'Google Sans Flex Variable', 'Google Sans Flex', 'Noto Sans TC', 'PingFang TC', 'Microsoft JhengHei UI', system-ui, sans-serif` | `14px / 400–500`、輔助 `12.5px` | `1.45` | `font-size-adjust: from-font` 消除換字 CLS |
| 數字、代碼與標籤 | `'Intel One Mono', ui-monospace, 'Cascadia Mono', Consolas, monospace` | KPI `22px / 500`、表內 `12.5px / 400`、徽章 `11.5px / 500` | `1.25` | 全面啟用 `font-variant-numeric: tabular-nums` |

### 字體載入與備援策略
- 拉丁文與等寬數字透過 Fontsource 本機打包（僅匯入必要 `latin` / `wght` 子集），確保離線可用。
- 正體中文 CJK（`Noto Sans TC`、`Noto Serif TC`）透過 Google Fonts `display=swap` 按 `unicode-range` 動態分塊載入；斷網無縫退回台灣常見系統字型。

## 3. 間距、圓角、階層與動效

- **基礎刻度**：`2px` 倍數（`2, 4, 6, 8, 10, 12, 16, 20, 24`）。
- **平面階層**：禁止浮誇投影；層級一律以底色差（`--bg-page` → `--bg-surface` → `--bg-inset`）與 `1px solid` 細線表達。
- **圓角**：面板／表格外框 `4px`、按鈕／輸入框 `4px`、徽章／狀態膠囊 `9999px`、圖表內部柱體 `0px`。
- **動效**：`--ease-sharp: cubic-bezier(0.72, 0, 0.12, 1)`、`--dur-fast: 150ms`、`--dur-base: 260ms`；`@media (prefers-reduced-motion: reduce)` 下將過渡縮短至近即時。

## 4. 核心元件規範

1. **`toolbar-strip`（控制列）**：單列或多列細線網格排列，所有原生 `<select>` / `<input>` / `<button>` 皆具 `min-block-size: 32px` 與明確 `<label for>`。
2. **`metric-cell`（KPI 格）**：上方等寬小標（`--text-secondary`），下方 `tabular-nums` 大字讀數（`--text-primary`），邊界以 `1px solid var(--hairline-deco)` 分隔。
3. **`core-matrix`（核心狀態矩陣）**：依 SoC 叢集拓撲分群顯示頻率、硬體上限與負載率條，忙碌／空閒／遷移皆附文字標籤與幾何標記。
4. **`chart-panel`（Canvas 儀表卡）**：外層 `<figure>` 包覆高 DPI `<canvas>`、`<figcaption>`、常駐圖例與同步語意化摘要數值列（供螢幕閱讀器存取）。
5. **`data-table`（跑分／明細表）**：語意化 `<table>` + `<caption>` + `scope="col"/"row"` + sticky 表頭；外層 `tabindex="0" role="region"` 支援純鍵盤捲動；容器寬度 `< 620px` 時依 `@container` 轉為卡片堆疊。
6. **原生 `<dialog>` 與 `[popover]`**：SoC 參數來源與信心度明細採用 `<dialog>`（`command="show-modal"`、`closedby="any"`）；主題切換與名詞解釋採用 `[popover]`。

## 5. 無障礙與強制對比規則

- 所有互動元件最小點擊目標 `>= 24×24 CSS px`（控制列按鈕 `>= 32px` 高）。
- `:focus-visible` 使用 `3px solid var(--focus-ring)` 與 `outline-offset: 2px`。
- `@media (forced-colors: active)` 下保留 `CanvasText` / `ButtonText` / `Highlight` 邊框與焦點環，不得只依賴背景填色表達選取態。
- 禁用任何 Retool 品牌色（`#518dd2`）、深黑預設底（`#151515`）或原始字體（`Saans`、`Px Grotesk`）。
