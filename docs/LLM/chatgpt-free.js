let __cpuSchedState = null;

const __clamp = (value, min, max) =>
  Math.min(max, Math.max(min, value));

const __number = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const __uniqueSorted = (values) =>
  [...new Set(values.filter(Number.isFinite))]
    .sort((a, b) => a - b);

function __normaliseOpps(raw) {
  if (!Array.isArray(raw)) return [];

  return __uniqueSorted(raw.map((item) => {
    if (typeof item === 'number') return item;

    if (item && typeof item === 'object') {
      return __number(
        item.mhz ?? item.freqMhz ?? item.frequencyMhz,
        NaN
      );
    }

    return NaN;
  }).filter((value) => value > 0));
}

function __normaliseTier(value) {
  const tier = String(value ?? '').toLowerCase();

  return ['prime', 'big', 'mid', 'little'].includes(tier)
    ? tier
    : 'big';
}

/**
 * 初始化 SoC 拓撲。
 * 支援不同 SoC 的叢集數量、核心數量與 OPP。
 */
function reset(soc) {
  const topology = Object.create(null);

  const sourceClusters = Array.isArray(soc?.clusters)
    ? soc.clusters
    : [];

  sourceClusters.forEach((cluster, index) => {
    if (!cluster || typeof cluster !== 'object') return;

    const id = String(
      cluster.id ?? cluster.clusterId ?? cluster.name ?? index
    );

    const opps = __normaliseOpps(
      cluster.oppsMhz ??
      cluster.opps ??
      cluster.frequenciesMhz ??
      cluster.freqsMhz
    );

    const sweetSpotMhz = __number(
      cluster.energySweetSpotMhz ??
      cluster.sweetSpotFreqMhz ??
      cluster.sweetFreqMhz,
      NaN
    );

    topology[id] = {
      tier: __normaliseTier(cluster.tier),
      opps,

      sweetSpotMhz:
        Number.isFinite(sweetSpotMhz) && sweetSpotMhz > 0
          ? sweetSpotMhz
          : null,

      coreCount: __number(
        cluster.coreCount ??
        cluster.numCores ??
        (Array.isArray(cluster.cores)
          ? cluster.cores.length
          : NaN),
        0
      )
    };
  });

  __cpuSchedState = {
    topology,

    previousCoreTempC: null,
    previousSkinTempC: null,
    previousTimeMs: null,

    coreRiseRate: 0,
    skinRiseRate: 0
  };
}

function __getState() {
  if (!__cpuSchedState) reset(null);

  return __cpuSchedState;
}

/**
 * 熱狀態估算。
 * 使用溫度變化率而非單次溫度，降低脈衝負載造成的控制震盪。
 */
function __thermalState(obs, state) {
  const timeMs = __number(obs.timeMs, 0);

  const coreTemp = __number(
    obs.thermal?.tCoreC,
    NaN
  );

  const skinTemp = __number(
    obs.thermal?.tSkinC,
    NaN
  );

  if (
    state.previousTimeMs !== null &&
    timeMs > state.previousTimeMs
  ) {
    const dt = timeMs - state.previousTimeMs;

    if (
      Number.isFinite(coreTemp) &&
      Number.isFinite(state.previousCoreTempC)
    ) {
      const rate =
        (coreTemp - state.previousCoreTempC) / dt;

      state.coreRiseRate =
        0.7 * state.coreRiseRate + 0.3 * rate;
    }

    if (
      Number.isFinite(skinTemp) &&
      Number.isFinite(state.previousSkinTempC)
    ) {
      const rate =
        (skinTemp - state.previousSkinTempC) / dt;

      state.skinRiseRate =
        0.7 * state.skinRiseRate + 0.3 * rate;
    }
  }

  if (Number.isFinite(coreTemp)) {
    state.previousCoreTempC = coreTemp;
  }

  if (Number.isFinite(skinTemp)) {
    state.previousSkinTempC = skinTemp;
  }

  state.previousTimeMs = timeMs;

  const headroom = __clamp(
    __number(obs.thermal?.thermalHeadroom, 0.5),
    0,
    1
  );

  const capRatio = __clamp(
    __number(obs.thermal?.thermalCapRatio, 1),
    0,
    1
  );

  const trendPenalty = __clamp(
    Math.max(0, state.coreRiseRate) * 8 +
    Math.max(0, state.skinRiseRate) * 4,
    0,
    0.22
  );

  return {
    headroom,
    capRatio,
    trendPenalty,

    effectiveHeadroom: __clamp(
      headroom - trendPenalty,
      0,
      1
    )
  };
}

/**
 * 建立跨 SoC 叢集模型。
 *
 * 算力：tier 權重 + 最高合法 OPP。
 * 能效：tier 功耗先驗 + 頻率倍率。
 *
 * 這些是缺乏實測資料時的啟發式代理值，
 * 並非實際硬體功耗曲線。
 */
function __buildClusterModels(obs, state) {
  const raw = (
    Array.isArray(obs.clusters) ? obs.clusters : []
  ).map((cluster, index) => {
    const id = String(cluster.id ?? index);

    const topology = state.topology[id] ?? {};

    const tier = __normaliseTier(
      cluster.tier ?? topology.tier
    );

    const observedOpps = __normaliseOpps(
      cluster.oppsMhz
    );

    const opps = observedOpps.length > 0
      ? observedOpps
      : (
          (topology.opps?.length ?? 0) > 0
            ? topology.opps
            : [__number(cluster.currentFreqMhz, 1)]
        );

    const minFreq = opps[0];

    const maxAllowed = __number(
      cluster.maxAllowedFreqMhz,
      opps[opps.length - 1]
    );

    let legalOpps = opps.filter(
      (freq) =>
        freq >= minFreq &&
        freq <= maxAllowed + 1e-6
    );

    if (legalOpps.length === 0) {
      legalOpps = [opps[0]];
    }

    return {
      id,
      tier,

      opps: legalOpps,

      minFreq: legalOpps[0],
      maxFreq: legalOpps[legalOpps.length - 1],

      currentFreq: __number(
        cluster.currentFreqMhz,
        legalOpps[0]
      ),

      topology,
      cores: []
    };
  });

  const globalMaxFreq = Math.max(
    1,
    ...raw.map((cluster) => cluster.maxFreq)
  );

  // 各級核心的相對效能權重。
  const tierPerf = {
    prime: 1.34,
    big: 1.14,
    mid: 0.94,
    little: 0.72
  };

  // 相對功耗先驗，數值越低代表預估能效越高。
  const tierPower = {
    prime: 1.52,
    big: 1.24,
    mid: 1.00,
    little: 0.78
  };

  // 無實測曲線時的單位能耗甜點頻率比例。
  const sweetRatio = {
    prime: 0.70,
    big: 0.60,
    mid: 0.51,
    little: 0.43
  };

  for (const cluster of raw) {
    const maxFreqRatio = __clamp(
      cluster.maxFreq / globalMaxFreq,
      0.1,
      1
    );

    cluster.performance =
      tierPerf[cluster.tier] *
      Math.pow(maxFreqRatio, 0.35);

    cluster.efficiency =
      1 / (
        tierPower[cluster.tier] *
        Math.pow(maxFreqRatio, 0.55)
      );

    cluster.sweetRatio = sweetRatio[cluster.tier];

    // 優先採用 SoC 提供的甜點頻率。
    if (
      Number.isFinite(cluster.topology.sweetSpotMhz)
    ) {
      const sweet = cluster.topology.sweetSpotMhz;

      cluster.sweetRatio = __clamp(
        (sweet - cluster.minFreq) /
        Math.max(1, cluster.maxFreq - cluster.minFreq),
        0,
        1
      );
    }
  }

  const maxPerformance = Math.max(
    1e-6,
    ...raw.map((cluster) => cluster.performance)
  );

  const maxEfficiency = Math.max(
    1e-6,
    ...raw.map((cluster) => cluster.efficiency)
  );

  for (const cluster of raw) {
    cluster.performanceNorm =
      cluster.performance / maxPerformance;

    cluster.efficiencyNorm =
      cluster.efficiency / maxEfficiency;

    cluster.sweetFreq =
      cluster.minFreq +
      cluster.sweetRatio *
      (cluster.maxFreq - cluster.minFreq);
  }

  return raw;
}

/**
 * 任務分類及優先級計算。
 *
 * Frame > Interactive Burst > I/O > Background
 */
function __classifyTask(task, nowMs) {
  const kind = String(task.kind ?? 'bg_compute');

  const isFrame =
    task.isFrameCritical === true ||
    kind === 'ui_frame' ||
    kind === 'render_frame';

  const isBurst = kind === 'interactive_burst';
  const isIo = kind === 'io_worker';

  const priority = __clamp(
    __number(task.priority, 50),
    0,
    100
  );

  const priorityScore = (100 - priority) * 0.7;

  const ageMs = __clamp(
    __number(task.runnableMs, 0),
    0,
    140
  );

  const demand = __clamp(
    Math.max(
      __number(task.ewmaUtil, 0),
      __number(task.recentWindowDemand, 0)
    ) / 1024,
    0,
    1
  );

  const runtimeMs = Math.max(
    1,
    __number(task.runtimeMs, 1)
  );

  const deadlineMs =
    task.deadlineMs === null ||
    task.deadlineMs === undefined
      ? null
      : __number(task.deadlineMs, NaN);

  let deadlineUrgency = 0;

  if (Number.isFinite(deadlineMs)) {
    const slackRatio =
      (deadlineMs - nowMs) / runtimeMs;

    deadlineUrgency = __clamp(
      1 - slackRatio / 4,
      0,
      1
    );
  }

  let category;
  let rank;

  if (isFrame) {
    category = 'frame';

    rank =
      1150 +
      priorityScore +
      deadlineUrgency * 170 +
      ageMs * 0.35;

  } else if (isBurst) {
    category = 'burst';

    rank =
      820 +
      priorityScore +
      deadlineUrgency * 110 +
      ageMs * 0.45 +
      demand * 25;

  } else if (isIo) {
    category = 'io';

    const ioWaitRatio = __clamp(
      __number(task.ioWaitRatio, 0),
      0,
      1
    );

    rank = (
      410 +
      priorityScore * 0.65 +
      ageMs * 0.3
    ) * (1 - 0.55 * ioWaitRatio);

  } else {
    category = 'background';

    // 背景需求只提供小幅加權，不能壓過互動突發。
    rank =
      300 +
      priorityScore +
      ageMs * 0.65 +
      demand * 18;
  }

  return {
    source: task,
    id: task.id,
    category,
    rank,
    demand,

    previousCoreId:
      task.prevCoreId === null ||
      task.prevCoreId === undefined
        ? null
        : __number(task.prevCoreId, NaN)
  };
}

function __nearestIndex(values, target) {
  let bestIndex = 0;
  let bestDistance = Infinity;

  for (let i = 0; i < values.length; i += 1) {
    const distance = Math.abs(values[i] - target);

    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }

  return bestIndex;
}

/**
 * 主排程器。
 */
function decide(obs) {
  const state = __getState();

  const thermal = __thermalState(obs, state);

  const clusterModels = __buildClusterModels(
    obs,
    state
  );

  const clusterById = new Map(
    clusterModels.map((cluster) => [
      cluster.id,
      cluster
    ])
  );

  // 建立核心與叢集關係。
  const cores = (
    Array.isArray(obs.cores) ? obs.cores : []
  ).map((core) => {
    const cluster = clusterById.get(
      String(core.clusterId)
    );

    return {
      coreId: __number(core.coreId, NaN),
      clusterId: String(core.clusterId),
      activeTaskId: core.activeTaskId,

      utilization: __clamp(
        __number(core.utilization, 0),
        0,
        1
      ),

      cluster
    };
  }).filter(
    (core) =>
      Number.isFinite(core.coreId) &&
      core.cluster
  );

  for (const core of cores) {
    core.cluster.cores.push(core);
  }

  const coreById = new Map(
    cores.map((core) => [
      core.coreId,
      core
    ])
  );

  const nowMs = __number(obs.timeMs, 0);

  // 只處理目前 runnable/running 任務。
  const tasks = (
    Array.isArray(obs.tasks) ? obs.tasks : []
  )
    .filter(
      (task) =>
        task &&
        (
          task.state === 'runnable' ||
          task.state === 'running'
        )
    )
    .map(
      (task) => __classifyTask(task, nowMs)
    );

  const taskById = new Map(
    tasks.map((task) => [
      String(task.id),
      task
    ])
  );

  // ------------------------------------------------
  // 1. 熱感知背景併發限制
  // ------------------------------------------------

  const backgroundCount = tasks.filter(
    (task) => task.category === 'background'
  ).length;

  let backgroundBudget = 0;

  if (
    backgroundCount > 0 &&
    thermal.effectiveHeadroom >= 0.10 &&
    cores.length > 0
  ) {
    const share =
      0.18 +
      0.68 * thermal.effectiveHeadroom;

    backgroundBudget = Math.min(
      backgroundCount,
      Math.max(
        1,
        Math.floor(cores.length * share)
      )
    );
  }

  // ------------------------------------------------
  // 2. 全域任務 / 核心配對
  // ------------------------------------------------

  const edges = [];

  for (const task of tasks) {
    for (const core of cores) {
      const cluster = core.cluster;

      const speed = cluster.performanceNorm;
      const efficiency = cluster.efficiencyNorm;

      let fit = 0;

      if (task.category === 'frame') {
        fit += speed * 105;

      } else if (task.category === 'burst') {
        fit += speed * 76;

      } else if (task.category === 'io') {
        fit += speed * 14 + efficiency * 8;

      } else {
        fit += efficiency * 45 - speed * 8;
      }

      // 核心親和性。
      let affinity = 0;

      // 保持目前正在執行的任務。
      if (
        String(core.activeTaskId) === String(task.id)
      ) {
        affinity += 130;
      }

      if (
        task.previousCoreId !== null &&
        Number.isFinite(task.previousCoreId)
      ) {
        if (core.coreId === task.previousCoreId) {
          affinity += 70;

        } else {
          const previousCore = coreById.get(
            task.previousCoreId
          );

          if (previousCore) {
            if (
              previousCore.clusterId === core.clusterId
            ) {
              affinity += 18;

            } else {
              const migrationPenalty =
                task.category === 'frame' ? 18 :
                task.category === 'burst' ? 28 :
                43;

              affinity -= migrationPenalty;
            }
          }
        }
      }

      edges.push({
        task,
        core,
        score: task.rank + fit + affinity
      });
    }
  }

  // 全域排序，而不是逐核心獨立貪婪。
  edges.sort(
    (a, b) =>
      b.score - a.score ||
      a.core.coreId - b.core.coreId
  );

  const coreAssignments = {};

  for (const core of cores) {
    coreAssignments[core.coreId] = null;
  }

  const assignedTaskIds = new Set();
  const assignedCoreIds = new Set();

  let assignedBackground = 0;

  for (const edge of edges) {
    const taskKey = String(edge.task.id);
    const coreId = edge.core.coreId;

    // 每個核心只能有一個任務。
    if (
      assignedTaskIds.has(taskKey) ||
      assignedCoreIds.has(coreId)
    ) {
      continue;
    }

    // 背景工作受熱感知併發預算限制。
    if (
      edge.task.category === 'background' &&
      assignedBackground >= backgroundBudget
    ) {
      continue;
    }

    coreAssignments[coreId] = edge.task.id;

    assignedTaskIds.add(taskKey);
    assignedCoreIds.add(coreId);

    if (edge.task.category === 'background') {
      assignedBackground += 1;
    }
  }

  // ------------------------------------------------
  // 3. 叢集 DVFS 控制
  // ------------------------------------------------

  const clusterFreqMhz = {};

  for (const cluster of clusterModels) {
    const assigned = [];

    for (const core of cluster.cores) {
      const taskId = coreAssignments[core.coreId];

      if (taskId !== null && taskId !== undefined) {
        const task = taskById.get(String(taskId));

        if (task) assigned.push(task);
      }
    }

    const averageUtil = cluster.cores.length > 0
      ? cluster.cores.reduce(
          (sum, core) => sum + core.utilization,
          0
        ) / cluster.cores.length
      : 0;

    const activeRatio =
      assigned.length /
      Math.max(1, cluster.cores.length);

    const demand = assigned.reduce(
      (max, task) => Math.max(max, task.demand),
      0
    );

    const load = __clamp(
      Math.max(
        averageUtil,
        demand,
        activeRatio * 0.55
      ),
      0,
      1
    );

    const hasFrame = assigned.some(
      (task) => task.category === 'frame'
    );

    const hasBurst = assigned.some(
      (task) => task.category === 'burst'
    );

    const hasIo = assigned.some(
      (task) => task.category === 'io'
    );

    const hasBackground = assigned.some(
      (task) => task.category === 'background'
    );

    let targetRatio;

    if (hasFrame) {
      targetRatio = Math.max(
        0.91,
        0.80 + 0.18 * load
      );

    } else if (hasBurst) {
      targetRatio = Math.max(
        0.77,
        0.68 + 0.18 * load
      );

    } else if (hasIo) {
      targetRatio = Math.max(
        cluster.sweetRatio,
        0.38 + 0.18 * load
      );

    } else if (hasBackground) {
      targetRatio =
        cluster.sweetRatio + 0.22 * load;

    } else {
      // 無任務時主動降至低頻。
      targetRatio =
        0.10 + 0.14 * averageUtil;
    }

    // 熱餘裕與硬體熱降頻雙重約束。
    const thermalCeiling = Math.min(
      0.58 + 0.42 * thermal.effectiveHeadroom,
      0.68 + 0.32 * thermal.capRatio
    );

    if (hasFrame) {
      // 幀任務優先保護。
      targetRatio = Math.min(
        Math.max(targetRatio, 0.86),
        Math.max(0.86, thermalCeiling)
      );

    } else if (hasBurst) {
      // 互動任務保留最低效能水位。
      targetRatio = Math.min(
        targetRatio,
        Math.max(0.72, thermalCeiling)
      );

    } else {
      targetRatio = Math.min(
        targetRatio,
        thermalCeiling
      );
    }

    targetRatio = __clamp(
      targetRatio,
      0,
      1
    );

    const targetMhz =
      cluster.minFreq +
      targetRatio *
      (cluster.maxFreq - cluster.minFreq);

    const urgent = hasFrame || hasBurst;

    let targetIndex;

    if (urgent) {
      // 緊急任務選擇不低於目標頻率的合法 OPP。
      targetIndex = cluster.opps.findIndex(
        (freq) => freq >= targetMhz - 1e-6
      );

      if (targetIndex < 0) {
        targetIndex = cluster.opps.length - 1;
      }

    } else {
      targetIndex = __nearestIndex(
        cluster.opps,
        targetMhz
      );
    }

    // DVFS 遲滯，避免相鄰 OPP 頻繁切換。
    const currentIndex = __nearestIndex(
      cluster.opps,
      cluster.currentFreq
    );

    if (
      !urgent &&
      currentIndex !== targetIndex
    ) {
      const span = Math.max(
        1,
        cluster.maxFreq - cluster.minFreq
      );

      const currentGap =
        Math.abs(
          cluster.opps[currentIndex] - targetMhz
        ) / span;

      // 只有小幅需求變化才保留原頻率。
      if (
        currentGap < 0.055 &&
        thermal.trendPenalty < 0.10
      ) {
        targetIndex = currentIndex;
      }
    }

    // 僅輸出合法 OPP。
    clusterFreqMhz[cluster.id] =
      cluster.opps[targetIndex];
  }

  return {
    coreAssignments,
    clusterFreqMhz
  };
}