# `cpu-sched-bench` LLM 調度演算法出題提示詞

> **promptVersion**：`1.1.0`  
> **simVersion**：`0.2.0-phase2`  
> **範疇聲明**：嚴格純 CPU 子系統（核心運算、叢集共享時脈 DVFS、切換延遲、跨叢集遷移成本、溫度相依漏電、二階 RC 熱網路與硬體降頻）。不包含 GPU / NPU / Modem / ISP / DRAM 模型；`120fps`（`8.3333 ms`）代表 CPU 端 `UI → RenderThread` 幀準備死線。
> **修訂紀錄**：`1.1.0` 補上 `reset(soc)` 傳入的 `SoCProfile` 唯讀型別契約（`ipcFactor`、`opps[].dynamicPowerMw`、`thermal` 等），明確區分 `reset(soc)` 的物件陣列 `opps` 與 `decide(obs)` 的純數值陣列 `oppsMhz`。

---

## 執行環境與契約（兩種挑戰共用）

請僅輸出**純 JavaScript（ES2022）**，不得使用任何網路、檔案或外部套件 API（`fetch`、`XMLHttpRequest`、`WebSocket`、`importScripts`、`indexedDB`、`caches`、`BroadcastChannel`、`navigator` 均被沙盒遮蔽）。  
你的程式碼須定義全域函式 `decide(obs)`，並可選擇性定義 `reset(soc)`（每次啟動新場景時呼叫一次）。

> **安全邊界聲明**：沙盒僅防誤觸 API 汙染與同步無窮迴圈（單批逾時 `50 ms` 將直接 `worker.terminate()`），非瀏覽器級惡意代碼安全沙盒。

### `SoCProfile`（傳入 `reset(soc)` 的唯讀硬體拓撲與熱網路規格）

注意：`reset(soc)` 收到的 `clusters[].opps` 是**物件陣列**（含 `voltageMv` 與 `dynamicPowerMw`），與 `decide(obs)` 內的純數值陣列 `oppsMhz` 不同。

```ts
interface SoCProfile {
  readonly id: string;
  readonly name: string;
  readonly vendor: 'Google' | 'Qualcomm' | 'Apple' | 'MediaTek';
  readonly processNode: string;
  readonly architectureSummary: string;
  readonly defaultSchedulerId: string;
  readonly clusters: readonly {
    readonly id: string;
    readonly name: string;
    readonly tier: 'prime' | 'big' | 'mid' | 'little';
    readonly coreCount: number;
    readonly archName: string;
    readonly ipcFactor: number; // 單週期相對算力；workRatePerMs = (freqMhz / 1000) * ipcFactor
    readonly opps: readonly {
      readonly freqMhz: number;
      readonly voltageMv: number;
      readonly dynamicPowerMw: number; // 單核滿載動態功耗 (mW)
      readonly capacity: number; // 正規化算力 (1..1024)
    }[]; // 嚴格遞增
    readonly idlePowerMw: number; // 單核淺休眠待命功耗 (mW)
    readonly leakageBaseMw: number; // 25°C 標稱電壓單核基準漏電功耗 (mW)
    readonly dvfsTransitionUs: number; // 叢集調頻延遲 (us)
  }[];
  readonly migrationCostUs: {
    readonly intraCluster: number;
    readonly interCluster: number;
  };
  readonly thermal: {
    readonly tEnvDefaultC: number;
    readonly cCoreJPerK: number;
    readonly cSkinJPerK: number;
    readonly rCoreToSkinKPerW: number;
    readonly rSkinToEnvNomKPerW: number;
    readonly leakageBetaPerK: number;
    readonly tCoreSoftThrottleC: number;
    readonly tCoreHardThrottleC: number;
    readonly tSkinSoftThrottleC: number;
    readonly tSkinHardThrottleC: number;
    readonly minThrottleRatio: number;
  };
}
```

### `SchedulerObservation`（傳入 `decide(obs)` 的唯讀盲測觀測）

正式評測強制鎖定 **`mode: 'blind'`** 與 **`coolingStrength: 50`**，並使用隱藏評測 Seed ＋ 負載參數微擾（突發間隔 `±10%`、運算量 `±8%`、背景執行緒 `±1`、室溫 `23–27°C`），請勿針對固定時間點寫死規則。

```ts
interface SchedulerObservation {
  readonly timeMs: number;
  readonly tickMs: number; // 1ms
  readonly mode: 'blind' | 'omniscient';
  readonly clusters: readonly {
    readonly id: string;
    readonly tier: 'prime' | 'big' | 'mid' | 'little';
    readonly currentFreqMhz: number;
    readonly maxAllowedFreqMhz: number; // 已受硬體熱降頻鉗制
    readonly oppsMhz: readonly number[];
  }[];
  readonly cores: readonly {
    readonly coreId: number;
    readonly clusterId: string;
    readonly tier: 'prime' | 'big' | 'mid' | 'little';
    readonly activeTaskId: number | null;
    readonly utilization: number; // 0..1
  }[];
  readonly thermal: {
    readonly tCoreC: number;
    readonly tSkinC: number;
    readonly thermalHeadroom: number; // 0.0 (已撞硬上限) .. 1.0 (無熱壓)
    readonly thermalCapRatio: number; // minThrottleRatio .. 1.0
  };
  readonly tasks: readonly {
    readonly id: number;
    readonly kind: 'ui_frame' | 'render_frame' | 'interactive_burst' | 'io_worker' | 'bg_compute';
    readonly priority: number; // 0 (最高) .. 100 (最低)
    readonly arrivalMs: number;
    readonly deadlineMs: number | null;
    readonly runtimeMs: number;
    readonly runnableMs: number;
    readonly ewmaUtil: number; // 0..1024
    readonly recentWindowDemand: number; // 近 16ms 需求估算 (0..1024)
    readonly ioWaitRatio: number; // 歷史 I/O 阻塞比例 (0..1)
    readonly isFrameCritical: boolean;
    readonly frameId: number | null;
    readonly prevCoreId: number | null;
    readonly state: 'runnable' | 'running';
  }[];
}
```

*(註：盲測模式下不存在 `totalWorkUnits` 與 `remainingWorkUnits`，切勿存取。)*

### `SchedulerDecision`（`decide(obs)` 必須回傳）

```ts
interface SchedulerDecision {
  readonly coreAssignments: Record<number, number | null>; // coreId -> taskId | null
  readonly clusterFreqMhz: Record<string, number>;         // clusterId -> oppsMhz 合法值
}
```

- 同一 `taskId` 若被重複指派至多個核心，僅最小 `coreId` 生效並計違規。
- 超出 `[minOpp, maxAllowedFreqMhz]` 的頻率將被自動鉗制並計違規。
- 漏填的 `coreId` 視為閒置；漏填的 `clusterId` 維持現行頻率。

### 評分權重（總分 100.0，方案 A 正式採計）

- **流暢 Fluency（35.0）**：加權掉幀嚴重度 `S_jank`（25.0，依四級膝點指數衰減＋連掉加權）＋ 未掉幀相鄰幀對 `MAD(Δft) × coverageRatio` `S_pacing`（10.0）。
- **溫控 Thermal（30.0）**：溫升越界積分 `S_excursion`（18.0）＋ 重度降頻佔比／斜率／切換次數 `S_throttle`（12.0）。
- **省電 Efficiency（20.0）**：相對該 SoC 理論下界能耗 `S_energy_per_work`（14.0）＋ 低負載高頻空轉浪費 `S_idle_waste`（6.0）。
- **速度 Speed（15.0）**：非幀互動突發 p90 延遲（相對單核基準正規化）`S_burst_lat`（9.0）＋ 背景任務相對吞吐 `S_bg_tput`（6.0）。
- 跨四級彙總僅對高權重的流暢與溫控套用平滑阻尼；速度 15 分不具否決權。

---

## 模板一：通用跨 SoC 挑戰（`general-cross-soc`）

請設計一個能同時適應 **三叢集大小核**（Tensor G5 / Snapdragon 8s Gen 3）、**雙層 P/E**（Apple A20 Pro）、**雙叢集／三叢集／四叢集全大核**（Snapdragon 8s Gen 4 / 8 Elite / 8 Elite Gen 5 / Dimensity 9400 / 9500）的通用行動 CPU 調度演算法：

1. 在 `reset(soc)` 階段根據 `soc.clusters` 動態推算各叢集算力與單位能耗甜點頻，不可寫死 `clusterId` 或核心數量。
2. 嚴格保護 `isFrameCritical`（120fps `UI → RenderThread` 串行幀）與 `interactive_burst`（不可被高 `recentWindowDemand` 的 `bg_compute` 餓死）。
3. 保留適當核心親和性（`prevCoreId`）降低跨叢集遷移成本（`interCluster` 成本高於 `intraCluster`）。
4. 隨 `thermal.thermalHeadroom` 與 `thermal.tCoreC` / `thermal.tSkinC` 趨勢主動收斂背景併發度與非必要高頻，避免脈衝波下撞牆震盪。
5. 請只輸出可執行的 JavaScript 程式碼區塊（內含 `reset(soc)` 與 `decide(obs)`），並附 3–5 行核心策略說明。

---

## 模板二：單一 SoC 特化挑戰（`single-soc-specialized`）

請針對指定 SoC（請替換下列佔位符）設計特化調度器：

- 目標 SoC：`{{SOC_NAME}}`（`{{SOC_ID}}`）
- 核心拓撲：`{{ARCH_SUMMARY}}`
- 叢集 ID 與頻率範圍：`{{CLUSTERS_SUMMARY}}`
- 熱網路特性：`R_cs = {{R_CS}} K/W`、`R_sa_nom = {{R_SA}} K/W`、`軟降頻 Core {{T_CORE_SOFT}}°C / Skin {{T_SKIN_SOFT}}°C`

設計目標：在官方盲測模式（`blind`、`coolingStrength = 50`、隱藏 Seed ＋ 負載微擾）下，最大化四級負載彙總分並維持零違規（`decisionViolations = 0`）。請只輸出可執行的 JavaScript 程式碼區塊（內含 `reset(soc)` 與 `decide(obs)`），並說明如何利用該 SoC 的叢集與熱網路特性。
