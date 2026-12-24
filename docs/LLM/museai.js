// cpu-sched-bench 通用跨 SoC 調度器（blind / coolingStrength=50）
// 策略：幀與互動突發以截止時間／等待年齡即時升頻並保留快速核心；
// 背景工作只在效率甜點頻、非幀叢集上填空，依 thermalHeadroom、
// 核心／外殼溫度與升溫速率主動收斂併發度，避免撞硬降頻後震盪；
// 親和性與 incumbency 抑制遷移，幀完成餘裕回饋調整幀頻率下限。
// reset(soc) 的 soc 欄位未在題目中定義，故對 clusters 做防禦式探測，
// 缺欄位時以 tier 推估算力與甜點頻；decide() 不依賴 reset 的資料也能運作。

var csbState = null;

function csbClamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function csbNum(v, fallback) { return (typeof v === 'number' && isFinite(v)) ? v : fallback; }

function csbTierCap(tier) {
  if (tier === 'prime') return 1.0;
  if (tier === 'big') return 0.82;
  if (tier === 'mid') return 0.55;
  return 0.32; // little
}
function csbSweetRatio(tier) {
  // 單位能耗甜點（相對該叢集最高 OPP）：小核電壓曲線較平，甜點比例較高。
  if (tier === 'prime') return 0.58;
  if (tier === 'big') return 0.60;
  if (tier === 'mid') return 0.62;
  return 0.66;
}

function csbFreshState() {
  return {
    socClusters: new Map(),      // clusterId -> {tier, opps, maxOpp, cap, sweet}
    clusterCache: new Map(),     // clusterId -> 跨 tick 重用的叢集物件
    frameFloor: 0.82,            // 幀任務目標算力下限（prime 滿頻 = 1.0），完成餘裕回饋調整
    burstFloor: 0.86,
    lastTimeMs: -1e9,
    lastFrameMs: -1e9,
    lastFrameArrivalMs: -1e9,
    framePeriodMs: 8.3333,
    lastFrameClusterId: null,
    prevFrameIds: new Set(),
    prevFrameTasks: new Map(),   // taskId -> {kind, deadlineMs}
    prevBurstTasks: new Map(),   // taskId -> {arrivalMs}
    seenRenderKind: false,
    taskState: new Map(),        // taskId -> {coreId, sinceMs, lastSeenMs}
    thermalSampleMs: -1e9,
    thermalSampleCoreC: null,
    tempRateCs: 0                // °C/s，EMA
  };
}

function reset(soc) {
  csbState = csbFreshState();
  var clusters = (soc && Array.isArray(soc.clusters)) ? soc.clusters : [];
  for (var i = 0; i < clusters.length; i++) {
    var c = clusters[i] || {};
    var oppsRaw = c.oppsMhz || c.opps || c.frequenciesMhz || c.frequencies || [];
    var opps = [];
    for (var j = 0; j < oppsRaw.length; j++) {
      var f = csbNum(oppsRaw[j], NaN);
      if (isFinite(f) && f > 0) opps.push(f);
    }
    opps.sort(function (a, b) { return a - b; });
    // 算力探測：capacity 可能是 0..1024 或 0..1，ipc 可能是相對值。
    var cap = csbTierCap(c.tier);
    var rawCap = csbNum(c.capacity, csbNum(c.ipc, csbNum(c.performance, NaN)));
    if (isFinite(rawCap) && rawCap > 0) {
      var norm = rawCap > 4 ? rawCap / 1024 : rawCap;
      if (norm >= 0.1 && norm <= 1.6) cap = norm;
    }
    if (c.id != null) {
      csbState.socClusters.set(String(c.id), {
        tier: c.tier || 'big',
        opps: opps,
        cap: cap,
        sweet: csbSweetRatio(c.tier)
      });
    }
  }
}

// 在合法 OPP 中挑頻率：ceil=true 取 >= desired 的最小值，否則取最接近者；
// 一律不超過 maxAllowed（除非所有 OPP 都高於它，此時只能取最低 OPP）。
function csbPickOpp(opps, desiredMhz, maxAllowedMhz, ceil) {
  var best = opps[0];
  var i, f;
  if (ceil) {
    for (i = 0; i < opps.length; i++) {
      f = opps[i];
      if (f <= maxAllowedMhz) best = f;
      if (f >= desiredMhz && f <= maxAllowedMhz) return f;
    }
    return best;
  }
  var bestDiff = Infinity;
  for (i = 0; i < opps.length; i++) {
    f = opps[i];
    if (f > maxAllowedMhz && i > 0) break;
    var d = Math.abs(f - desiredMhz);
    if (d < bestDiff) { bestDiff = d; best = f; }
  }
  return best;
}

function csbTaskClass(t) {
  if (t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame') return 0;
  if (t.kind === 'interactive_burst') return 1;
  if (t.kind === 'io_worker') return 2;
  return 3; // bg_compute 與未知種類
}

function decide(obs) {
  if (!csbState) reset(null);
  var S = csbState;
  var now = csbNum(obs && obs.timeMs, 0);
  if (now < S.lastTimeMs - 1) { // 新場景未呼叫 reset 時自行重置學習狀態
    var keepSoc = S.socClusters;
    csbState = S = csbFreshState();
    S.socClusters = keepSoc;
  }
  S.lastTimeMs = now;

  var clustersIn = (obs && Array.isArray(obs.clusters)) ? obs.clusters : [];
  var coresIn = (obs && Array.isArray(obs.cores)) ? obs.cores : [];
  var tasksIn = (obs && Array.isArray(obs.tasks)) ? obs.tasks : [];
  var thermal = (obs && obs.thermal) || {};
  var headroom = csbClamp(csbNum(thermal.thermalHeadroom, 1), 0, 1);
  var tCore = csbNum(thermal.tCoreC, 40);
  var tSkin = csbNum(thermal.tSkinC, 32);
  var i, j, t;

  // ---- 升溫速率（每 >=50ms 取樣一次）----
  if (S.thermalSampleCoreC !== null && now - S.thermalSampleMs >= 50) {
    var rate = (tCore - S.thermalSampleCoreC) / ((now - S.thermalSampleMs) / 1000);
    S.tempRateCs = S.tempRateCs * 0.6 + rate * 0.4;
    S.thermalSampleMs = now;
    S.thermalSampleCoreC = tCore;
  } else if (S.thermalSampleCoreC === null) {
    S.thermalSampleMs = now;
    S.thermalSampleCoreC = tCore;
  }

  // ---- 叢集資訊（物件與排序後 OPP 跨 tick 快取，避免每 tick 重建）----
  var clusterList = [];
  var clusterByKey = new Map();
  for (i = 0; i < clustersIn.length; i++) {
    var c = clustersIn[i];
    var key = String(c.id);
    var cl = S.clusterCache.get(key);
    var rawOpps = Array.isArray(c.oppsMhz) ? c.oppsMhz : null;
    if (!cl) {
      cl = { key: key, assigned: [], lastRatio: 0, lastLatencyMs: -1e9, lastFrameMs: -1e9,
             oppsRef: null, opps: null };
      S.clusterCache.set(key, cl);
    }
    if (rawOpps && rawOpps.length && cl.oppsRef !== rawOpps) {
      var cached = cl.opps;
      var sameShape = cached && cached.length === rawOpps.length &&
        cached[0] === Math.min(rawOpps[0], rawOpps[rawOpps.length - 1]) &&
        cached[cached.length - 1] === Math.max(rawOpps[0], rawOpps[rawOpps.length - 1]);
      if (!sameShape) {
        cl.opps = rawOpps.filter(function (f) {
          return typeof f === 'number' && isFinite(f) && f > 0;
        }).sort(function (a, b) { return a - b; });
      }
      cl.oppsRef = rawOpps;
    }
    var socInfo = S.socClusters.get(key);
    if (!cl.opps || !cl.opps.length) {
      cl.opps = (socInfo && socInfo.opps.length) ? socInfo.opps
        : [csbNum(c.currentFreqMhz, 1000)];
      cl.oppsRef = null;
    }
    cl.id = c.id;
    cl.tier = c.tier || (socInfo && socInfo.tier) || 'big';
    cl.minOpp = cl.opps[0];
    cl.maxOpp = cl.opps[cl.opps.length - 1];
    cl.maxAllowed = csbNum(c.maxAllowedFreqMhz, cl.maxOpp);
    cl.currentFreq = csbNum(c.currentFreqMhz, cl.minOpp);
    cl.cap = socInfo ? socInfo.cap : csbTierCap(cl.tier);
    cl.sweet = socInfo ? socInfo.sweet : csbSweetRatio(cl.tier);
    cl.curRatio = cl.maxOpp > 0 ? cl.currentFreq / cl.maxOpp : 0;
    cl.coreCount = 0;
    cl.assigned.length = 0;
    cl.hasFrame = false; cl.hasLatency = false; cl.hasBg = false; cl.hasIo = false; cl.bgCount = 0;
    cl.targetRatio = 0;
    clusterList.push(cl);
    clusterByKey.set(key, cl);
  }

  var coreClusterKey = new Map(); // coreId -> cluster key
  var coreClusters = new Array(coresIn.length); // 與 coresIn 同序的叢集物件
  var hasLittleMid = false;
  var primeCoreCount = 0;
  var freeFast = 0;
  for (i = 0; i < coresIn.length; i++) {
    var core0 = coresIn[i];
    var cl0 = clusterByKey.get(String(core0.clusterId));
    coreClusters[i] = cl0 || null;
    if (cl0) cl0.coreCount++;
    coreClusterKey.set(core0.coreId, String(core0.clusterId));
    if (core0.tier === 'little' || core0.tier === 'mid') hasLittleMid = true;
    if (core0.tier === 'prime') primeCoreCount++;
    if (core0.tier === 'prime' || core0.tier === 'big') freeFast++;
  }

  // ---- 任務包裝：類別／急迫度／需求只算一次 ----
  var currentIds = new Set();
  var frameActive = false, burstActive = false;
  var wrappers = new Array(tasksIn.length);
  for (i = 0; i < tasksIn.length; i++) {
    t = tasksIn[i];
    currentIds.add(t.id);
    if (t.kind === 'render_frame') S.seenRenderKind = true;
    var cls = csbTaskClass(t);
    if (cls === 0) frameActive = true;
    else if (cls === 1) burstActive = true;
    var st = S.taskState.get(t.id);
    wrappers[i] = {
      t: t, cls: cls,
      slack: (t.deadlineMs === null || t.deadlineMs === undefined) ? Infinity : t.deadlineMs - now,
      age: Math.max(now - csbNum(t.arrivalMs, now), csbNum(t.runnableMs, 0)),
      demand: csbClamp(Math.max(csbNum(t.recentWindowDemand, 0),
        csbNum(t.ewmaUtil, 0) * 0.85) / 1024, 0, 1.2),
      runnableMs: csbNum(t.runnableMs, 0),
      priority: csbNum(t.priority, 50),
      incumbentSince: (st && st.coreId !== null) ? st.sinceMs : null,
      prevClusterKey: (t.prevCoreId === null || t.prevCoreId === undefined)
        ? null : (coreClusterKey.get(t.prevCoreId) || null)
    };
  }

  // ---- 幀／突發完成回饋（只看 render 完成；UI 完成時幀還沒結束）----
  S.prevFrameTasks.forEach(function (info, id) {
    if (currentIds.has(id)) return;
    if (S.seenRenderKind && info.kind !== 'render_frame') return;
    if (info.deadlineMs === null || info.deadlineMs === undefined) return;
    var slack = info.deadlineMs - now;
    if (slack < 0.5) S.frameFloor += 0.05;
    else if (slack < 1.2) S.frameFloor += 0.025;
    else if (slack > 3.5) S.frameFloor -= 0.015;
    else if (slack > 2.0) S.frameFloor -= 0.007;
    S.frameFloor = csbClamp(S.frameFloor, 0.68, 1.0);
  });
  S.prevBurstTasks.forEach(function (info, id) {
    if (currentIds.has(id)) return;
    var latency = now - info.arrivalMs;
    if (latency > 16) S.burstFloor += 0.03;
    else if (latency < 6) S.burstFloor -= 0.01;
    S.burstFloor = csbClamp(S.burstFloor, 0.72, 1.0);
  });
  S.prevFrameTasks.clear();
  S.prevBurstTasks.clear();

  // ---- 幀到達節奏學習（供預升頻與保留 prime）----
  var newFrameIds = new Set();
  for (i = 0; i < wrappers.length; i++) {
    var w0 = wrappers[i];
    t = w0.t;
    if (w0.cls === 0) {
      S.lastFrameMs = now;
      S.prevFrameTasks.set(t.id, { kind: t.kind, deadlineMs: t.deadlineMs });
      if (t.frameId !== null && t.frameId !== undefined) {
        newFrameIds.add(t.frameId);
        if (!S.prevFrameIds.has(t.frameId)) {
          if (S.lastFrameArrivalMs > -1e8) {
            var interval = now - S.lastFrameArrivalMs;
            if (interval >= 4 && interval <= 40) {
              S.framePeriodMs = S.framePeriodMs * 0.7 + interval * 0.3;
            }
          }
          S.lastFrameArrivalMs = now;
        }
      }
    } else if (w0.cls === 1) {
      S.prevBurstTasks.set(t.id, { arrivalMs: csbNum(t.arrivalMs, now) });
    }
  }
  S.prevFrameIds = newFrameIds;
  var frameRecent = now - S.lastFrameMs < 40;
  var nextFrameEtaMs = (S.lastFrameArrivalMs > -1e8)
    ? (S.lastFrameArrivalMs + S.framePeriodMs - now) : Infinity;
  var reservePrime = frameRecent && !frameActive && nextFrameEtaMs < 3.5;

  // ---- 熱壓力 -> 背景併發係數 ----
  var bgFactor;
  if (headroom >= 0.75) bgFactor = 1.0;
  else if (headroom >= 0.60) bgFactor = 0.85;
  else if (headroom >= 0.45) bgFactor = 0.68;
  else if (headroom >= 0.30) bgFactor = 0.45;
  else if (headroom >= 0.15) bgFactor = 0.22;
  else bgFactor = 0.08;
  var tempFactor = 1.0;
  if (tCore > 90 || tSkin > 44) tempFactor = 0.25;
  else if (tCore > 86 || tSkin > 42.5) tempFactor = 0.45;
  else if (tCore > 82 || tSkin > 41) tempFactor = 0.65;
  else if (tCore > 78 || tSkin > 39.5) tempFactor = 0.85;
  if (S.tempRateCs > 1.5 && tCore > 72) tempFactor = Math.min(tempFactor, 0.5);
  else if (S.tempRateCs > 0.8 && tCore > 75) tempFactor = Math.min(tempFactor, 0.7);
  bgFactor = Math.min(bgFactor, tempFactor);
  if (frameActive) bgFactor *= 0.9;
  var thermalEmergency = headroom < 0.05 && tCore > 92;
  var bgLimit = Math.min(Math.floor(Math.max(0, coresIn.length - 1) * bgFactor), 6);
  if (!thermalEmergency && bgFactor > 0.03) bgLimit = Math.max(bgLimit, 1);

  // ---- 任務排序：類別 > 截止急迫 > 優先級 > 等待年齡；背景優先留任 ----
  wrappers.sort(function (a, b) {
    if (a.cls !== b.cls) return a.cls - b.cls;
    if (a.cls === 3) {
      var incA = (a.incumbentSince !== null && now - a.incumbentSince < 64) ? 1 : 0;
      var incB = (b.incumbentSince !== null && now - b.incumbentSince < 64) ? 1 : 0;
      // 等待過久者可搶占已跑滿一個 quantum 的留任者，避免餓死。
      if (a.runnableMs > 800 && incB && now - b.incumbentSince > 32) return -1;
      if (b.runnableMs > 800 && incA && now - a.incumbentSince > 32) return 1;
      if (incA !== incB) return incB - incA;
    }
    if (a.slack !== b.slack) return a.slack - b.slack;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.runnableMs - a.runnableMs;
  });

  // ---- 每個任務的目標算力（prime 滿頻 = 1.0）----
  function desiredCapacity(w) {
    if (w.cls === 0) {
      var urgency = w.slack <= 1.5 ? 1.0 : w.slack <= 3 ? 0.94 : w.slack <= 5 ? 0.88 : 0;
      return Math.max(S.frameFloor, w.demand * 1.45, urgency);
    }
    if (w.cls === 1) {
      // 新到達突發尚無需求歷史，不能因 demand=0 就降頻；跑過一段才信任低需求。
      var base = S.burstFloor * ((w.demand > 0.18 || csbNum(w.t.runtimeMs, 0) <= 2) ? 1 : 0.78);
      var ageCap = w.age > 10 ? 1.0 : (w.age > 5 ? 0.96 : (w.age > 2.5 ? 0.92 : 0));
      var capWanted = Math.max(base, w.demand * 1.5, ageCap);
      if (csbNum(w.t.ioWaitRatio, 0) > 0.5 && w.demand < 0.2) {
        capWanted = Math.min(capWanted, 0.65);
      }
      if (headroom < 0.15) capWanted = Math.min(capWanted, 0.92);
      return capWanted;
    }
    if (w.cls === 2) {
      var ioCap = csbClamp(w.demand * 1.35 + 0.03, 0.06, 0.5);
      if (w.slack < 5) ioCap = Math.max(ioCap, 0.7);
      else if (w.age > 30) ioCap = Math.max(ioCap, 0.45);
      return ioCap;
    }
    return w.demand; // bg：以甜點頻為準，demand 只用於核心適配
  }

  // ---- 核心評分 ----
  var assignedFlags = new Array(coresIn.length).fill(false);
  var assignments = {};
  for (i = 0; i < coresIn.length; i++) assignments[coresIn[i].coreId] = null;
  var assignedBg = 0;

  function coreScore(w, core, cluster, wantCap) {
    var tier = core.tier || cluster.tier;
    var score = 0;
    if (w.cls === 0) {
      score += tier === 'prime' ? 100 : tier === 'big' ? 82 : tier === 'mid' ? 45 : 10;
    } else if (w.cls === 1) {
      score += tier === 'prime' ? 92 : tier === 'big' ? 88 : tier === 'mid' ? 55 : 20;
      // 幀即將到達且 prime 只有一顆：互動先去 big，prime 留給幀。
      if (tier === 'prime' && primeCoreCount <= 1 && (frameActive || reservePrime)) score -= 30;
    } else if (w.cls === 2) {
      if (w.demand > 0.35) score += tier === 'mid' ? 90 : tier === 'big' ? 72 : tier === 'little' ? 42 : 30;
      else score += tier === 'little' ? 90 : tier === 'mid' ? 80 : tier === 'big' ? 45 : 15;
    } else {
      if (hasLittleMid) {
        // 低需求背景先填小核（單位能耗最低），高需求才上中核換吞吐。
        if (w.demand < 0.35) score += tier === 'little' ? 90 : tier === 'mid' ? 84 : tier === 'big' ? 68 : 28;
        else score += tier === 'mid' ? 88 : tier === 'little' ? 82 : tier === 'big' ? 72 : 30;
      }
      else score += tier === 'big' ? 88 : tier === 'prime' ? 55 : 60;
      if (tier === 'prime' && (frameActive || frameRecent)) score -= 55;
    }

    // 算力適配：目標算力達不到要扣分；低需求任務佔大核也扣分。
    // 背景需求飽和時不該因此排除小核（效率優先於單核吞吐），適配需求封頂。
    var fitCap = w.cls === 3 ? Math.min(wantCap, 0.4) : wantCap;
    if (fitCap > cluster.cap) score -= (fitCap - cluster.cap) * 90;
    if (w.cls >= 2 && w.demand < 0.25 && (tier === 'prime' || tier === 'big')) score -= 12;

    // 現行頻率的即時算力：DVFS 還沒升上去前，正在高頻的叢集先跑得快。
    var curRatio = cluster.curRatio;
    if (w.cls <= 1) score += cluster.cap * curRatio * 42;
    else if (curRatio > 0.75) score -= (curRatio - 0.6) * 55; // 背景在高電壓下跑很耗能
    else if (curRatio >= cluster.sweet - 0.12 && curRatio <= cluster.sweet + 0.12) score += 6;

    // 親和性與留任：跨叢集遷移成本最高。急迫時親和性讓位給算力。
    var affinityScale = 1;
    if (w.cls === 0 && w.slack < 3) affinityScale = 0.45;
    else if (w.cls === 1 && w.age > 8) affinityScale = 0.5;
    if (w.t.prevCoreId !== null && w.t.prevCoreId !== undefined) {
      if (w.t.prevCoreId === core.coreId) score += 38 * affinityScale;
      else if (w.prevClusterKey === cluster.key) score += 16 * affinityScale;
      else score -= 10 * affinityScale;
    }
    if (core.activeTaskId === w.t.id) score += 25 * affinityScale;

    // 叢集耦合：同叢集共享頻率。背景擠進幀叢集會在高電壓下空耗；
    // 背景彼此打包可讓其他叢集降到最低頻。
    if (w.cls === 3) {
      if (cluster.hasFrame) score -= 48;
      else if (cluster.hasLatency) score -= 26;
      else if (cluster.hasBg) score += 12;
      else if (cluster.assigned.length === 0) score += 4;
    } else if (w.cls === 2) {
      if (cluster.hasFrame) score -= 30;
      else if (cluster.hasBg || cluster.hasIo) score += 8;
    } else if (w.cls === 1) {
      if (cluster.hasFrame) score += 10; // 共用已升好的頻率，不必再拉高另一叢集
    } else if (cluster.hasBg || cluster.hasIo) {
      score -= 8;
    }
    if (w.cls <= 1 && cluster.assigned.length === 0) score += 4;

    // 背景／I/O 不要佔掉最後一顆快速核心（幀／突發隨時會來）。
    if (w.cls >= 2 && (tier === 'prime' || tier === 'big') && frameRecent && freeFast <= 1) {
      score -= 35;
    }
    if (w.cls === 3 && headroom < 0.3) {
      if (tier === 'prime' || tier === 'big') score -= 18;
      else if (tier === 'mid') score -= headroom < 0.15 ? 20 : 10; // 熱壓下背景退回小核
    }

    return score - core.coreId * 0.01; // 確定性 tie-break
  }

  for (i = 0; i < wrappers.length; i++) {
    var w = wrappers[i];
    t = w.t;
    if (w.cls === 3 && assignedBg >= bgLimit) continue;
    var wantCap = desiredCapacity(w);

    var bestCore = null, bestCluster = null, bestScore = -Infinity, bestIdx = -1;
    for (j = 0; j < coresIn.length; j++) {
      if (assignedFlags[j]) continue;
      var cluster = coreClusters[j];
      if (!cluster) continue;
      var core = coresIn[j];
      if (w.cls === 3 && w.runnableMs < 600) {
        // 背景不進幀／高頻延遲叢集（高電壓空耗），改選其他叢集或等待；
        // 剛開始跑的留任者例外，避免頻繁切換。熱餘裕充足時允許少量共置換吞吐。
        var incumbentRecent = core.activeTaskId === t.id &&
          w.incumbentSince !== null && now - w.incumbentSince < 32;
        if (!incumbentRecent) {
          if (cluster.hasFrame) continue;
          if (cluster.hasLatency && cluster.targetRatio >= 0.8 &&
              !(headroom > 0.6 && cluster.bgCount < 2)) continue;
          if (core.tier === 'prime' && frameRecent) continue;
        }
      }
      var s = coreScore(w, core, cluster, wantCap);
      if (s > bestScore) { bestScore = s; bestCore = core; bestCluster = cluster; bestIdx = j; }
    }
    if (!bestCore) continue;

    var targetRatio;
    if (w.cls === 3) {
      targetRatio = bestCluster.sweet;
      if (headroom < 0.15) targetRatio -= 0.18;
      else if (headroom < 0.3) targetRatio -= 0.12;
      else if (headroom > 0.65 && !frameActive && !burstActive) targetRatio += 0.03;
      if (w.runnableMs > 800) targetRatio += 0.04;
      targetRatio = csbClamp(targetRatio, 0.3, 0.7);
    } else {
      targetRatio = csbClamp(wantCap / Math.max(bestCluster.cap, 0.05), 0, 1);
    }

    assignedFlags[bestIdx] = true;
    if (bestCore.tier === 'prime' || bestCore.tier === 'big') freeFast--;
    assignments[bestCore.coreId] = t.id;
    bestCluster.assigned.push(w.cls);
    if (targetRatio > bestCluster.targetRatio) bestCluster.targetRatio = targetRatio;
    if (w.cls === 0) { bestCluster.hasFrame = true; S.lastFrameClusterId = bestCluster.key; }
    if (w.cls <= 1) bestCluster.hasLatency = true;
    if (w.cls === 2) bestCluster.hasIo = true;
    if (w.cls === 3) { bestCluster.hasBg = true; bestCluster.bgCount++; assignedBg++; }

    var prevState = S.taskState.get(t.id);
    if (!prevState || prevState.coreId !== bestCore.coreId) {
      S.taskState.set(t.id, { coreId: bestCore.coreId, sinceMs: now, lastSeenMs: now });
    } else {
      prevState.lastSeenMs = now;
    }
  }

  if (S.taskState.size > 512) {
    S.taskState.forEach(function (st2, id) {
      if (now - st2.lastSeenMs > 5000) S.taskState.delete(id);
    });
  }

  // ---- 叢集頻率決策 ----
  var freqDecision = {};
  for (i = 0; i < clusterList.length; i++) {
    var cluster2 = clusterList[i];
    if (cluster2.hasLatency) cluster2.lastLatencyMs = now;
    if (cluster2.hasFrame) cluster2.lastFrameMs = now;

    var desiredMhz;
    var ceil = cluster2.hasLatency;
    if (cluster2.assigned.length === 0) {
      // 空叢集：幀即將到達時預升頻抵銷 DVFS 延遲；剛跑完幀短暫保持；
      // 其餘立刻降到最低 OPP，避免低負載高頻空轉。
      var anticipating = frameRecent && !frameActive &&
        S.lastFrameClusterId === cluster2.key && nextFrameEtaMs < 2.5 && nextFrameEtaMs > -4;
      if (anticipating) {
        var ratio = Math.min(Math.max(
          S.frameFloor / Math.max(cluster2.cap, 0.05), 0.62), 1);
        desiredMhz = ratio * cluster2.maxOpp;
        ceil = true;
      } else if (now - cluster2.lastFrameMs < 8) {
        desiredMhz = Math.max(Math.min(cluster2.lastRatio, 0.7) * cluster2.maxOpp,
          cluster2.minOpp);
      } else if (now - cluster2.lastLatencyMs < 4) {
        desiredMhz = Math.max(Math.min(cluster2.lastRatio, 0.62) * cluster2.maxOpp,
          cluster2.minOpp);
      } else {
        desiredMhz = cluster2.minOpp;
      }
    } else {
      // 降頻平滑：含延遲任務的叢集緩降，減少頻率震盪與 pacing 抖動；
      // 純背景／I/O 叢集與熱緊急時立刻降到目標。
      var targetRatio2 = cluster2.targetRatio;
      if (cluster2.hasLatency && !thermalEmergency &&
          targetRatio2 < cluster2.lastRatio - 0.18) {
        targetRatio2 = cluster2.lastRatio - 0.18;
      }
      desiredMhz = targetRatio2 * cluster2.maxOpp;
    }

    // 與現行頻率夠接近就維持，避免無謂 DVFS 切換。
    var cur = cluster2.currentFreq;
    var chosen;
    if (cur >= cluster2.minOpp && cur <= cluster2.maxAllowed &&
        cluster2.opps.indexOf(cur) !== -1 &&
        Math.abs(cur - desiredMhz) <= cluster2.maxOpp * 0.03) {
      chosen = cur;
    } else {
      chosen = csbPickOpp(cluster2.opps, desiredMhz, cluster2.maxAllowed, ceil);
    }
    freqDecision[cluster2.id] = chosen;
    cluster2.lastRatio = cluster2.maxOpp > 0 ? chosen / cluster2.maxOpp : 0;
  }

  return { coreAssignments: assignments, clusterFreqMhz: freqDecision };
}
