// Server-side memory guard for the official host process.
//
// Why this exists (2026-11-09 incident): host pid 1682346 (official 3.16.3
// utility host) grew from 402 MB to 3.75 GB of anonymous memory in ten minutes
// — 2.6 GB of it Buffers, JS heap only ~340 MB — while three review subagents
// were running. This box has 15.8 GB RAM + 10 GB swap; swap hit 0 free, the
// machine started thrashing, /api/health answered in 11-19 s and the web UI was
// unusable for minutes. Nothing in the stack noticed: hosts are only reaped for
// being idle, never for being huge, and the kernel OOM killer only fires after
// the whole box is already wedged.
//
// Thresholds are proportional to the machine, not fixed MB values: the guard has
// to leave headroom on a 64 GB box and still act on an 8 GB one. Both sides are
// derived from /proc/meminfo at sample time:
//
//   RAM-relative (MemTotal)        available-relative (MemTotal + SwapTotal)
//   ------------------------       ---------------------------------------
//   warnRssMb   = max(768,  6%)    minAvailMb  = max(512,  10%)
//   killRssMb   = max(768,  8%)    softAvailMb = max(1024, 18%)
//   hardRssMb   = max(2048, 20%)
//
// On this box (15480 MB RAM + 10240 MB swap) that resolves to: warn 929 MB,
// kill 1238 MB, hard 3096 MB, minAvail 2572 MB, softAvail 4630 MB. The incident
// state (host 3700 MB, MemAvailable 2300 MB, swap 0) therefore trips rule 1.
//
// The guard is deliberately conservative — it must never kill work for being
// merely large:
//
//   warn     one log line when a host crosses warnRssMb (re-logged every
//            WARN_REPEAT_MS while it stays over);
//   reclaim  only when the machine is genuinely short of memory (available
//            memory incl. swap <= minAvailMb) AND some host is actually the hog
//            (RSS >= killRssMb), or when one host is absurdly large
//            (RSS >= hardRssMb) while available memory is already tight
//            (< softAvailMb);
//   at most one reclaim per COOLDOWN_MS, and only the biggest host is picked.
//
// Cost: two procfs reads (one per host + /proc/meminfo) every INTERVAL_MS
// (default 15 s). Nothing runs on the request path.
//
// Env — ratios (fraction of the machine, these are the defaults):
//   ZCODE_WEBUI_MEM_GUARD=0|off          disable the guard entirely
//   ZCODE_WEBUI_MEM_GUARD_INTERVAL_MS    default 15000
//   ZCODE_WEBUI_MEM_GUARD_AVAIL_PCT      default 0.10  (of RAM+swap)
//   ZCODE_WEBUI_MEM_GUARD_SOFT_AVAIL_PCT default 0.18  (of RAM+swap)
//   ZCODE_WEBUI_MEM_GUARD_WARN_RSS_PCT   default 0.06  (of RAM)
//   ZCODE_WEBUI_MEM_GUARD_KILL_RSS_PCT   default 0.08  (of RAM)
//   ZCODE_WEBUI_MEM_GUARD_HARD_RSS_PCT   default 0.20  (of RAM)
//   ZCODE_WEBUI_MEM_GUARD_WARN_REPEAT_MS default 300000
//   ZCODE_WEBUI_MEM_GUARD_COOLDOWN_MS    default 300000
// Env — absolute overrides (set only to pin a value regardless of machine size;
// the legacy *_MB names still work and win over the ratios):
//   ZCODE_WEBUI_MEM_GUARD_WARN_RSS_MB / _KILL_RSS_MB / _HARD_RSS_MB
//   ZCODE_WEBUI_MEM_GUARD_MIN_AVAIL_MB / _SOFT_AVAIL_MB
import { readdirSync, readFileSync } from 'node:fs';

function envNum(name, dflt) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function envOverride(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function memoryGuardConfig() {
  const off = /^(0|off|false|no)$/i.test(String(process.env.ZCODE_WEBUI_MEM_GUARD || ''));
  return {
    enabled: !off,
    intervalMs: Math.max(2000, envNum('ZCODE_WEBUI_MEM_GUARD_INTERVAL_MS', 15000)),
    warnRepeatMs: envNum('ZCODE_WEBUI_MEM_GUARD_WARN_REPEAT_MS', 300000),
    cooldownMs: envNum('ZCODE_WEBUI_MEM_GUARD_COOLDOWN_MS', 300000),
    // proportions of the machine (see the header table)
    availPct: envNum('ZCODE_WEBUI_MEM_GUARD_AVAIL_PCT', 0.10),
    softAvailPct: envNum('ZCODE_WEBUI_MEM_GUARD_SOFT_AVAIL_PCT', 0.18),
    warnRssPct: envNum('ZCODE_WEBUI_MEM_GUARD_WARN_RSS_PCT', 0.06),
    killRssPct: envNum('ZCODE_WEBUI_MEM_GUARD_KILL_RSS_PCT', 0.08),
    hardRssPct: envNum('ZCODE_WEBUI_MEM_GUARD_HARD_RSS_PCT', 0.20),
    treeWarnPct: envNum('ZCODE_WEBUI_MEM_GUARD_TREE_WARN_PCT', 0.20),
    // floors for machines too small for the ratios to be meaningful
    warnRssMbFloor: 768,
    killRssMbFloor: 768,
    hardRssMbFloor: 2048,
    treeWarnMbFloor: 2048,
    minAvailMbFloor: 512,
    softAvailMbFloor: 1024,
    // explicit absolute overrides (legacy env names)
    warnRssMbOverride: envOverride('ZCODE_WEBUI_MEM_GUARD_WARN_RSS_MB'),
    killRssMbOverride: envOverride('ZCODE_WEBUI_MEM_GUARD_KILL_RSS_MB'),
    hardRssMbOverride: envOverride('ZCODE_WEBUI_MEM_GUARD_HARD_RSS_MB'),
    treeWarnMbOverride: envOverride('ZCODE_WEBUI_MEM_GUARD_TREE_WARN_MB'),
    minAvailMbOverride: envOverride('ZCODE_WEBUI_MEM_GUARD_MIN_AVAIL_MB'),
    softAvailMbOverride: envOverride('ZCODE_WEBUI_MEM_GUARD_SOFT_AVAIL_MB'),
  };
}

// /proc/meminfo → totals and free memory. Returns null when the file cannot be
// read (non-Linux sandbox) so callers can degrade to warn-only.
export function sampleSystemMemory() {
  try {
    const text = readFileSync('/proc/meminfo', 'utf8');
    const pick = (key) => {
      const m = text.match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'));
      return m ? Number(m[1]) : null;
    };
    const availKb = pick('MemAvailable');
    if (availKb === null) return null;
    const totalKb = pick('MemTotal');
    const swapTotalKb = pick('SwapTotal');
    const swapFreeKb = pick('SwapFree');
    return {
      memTotalMb: totalKb === null ? null : Math.round(totalKb / 1024),
      memAvailableMb: Math.round(availKb / 1024),
      swapTotalMb: swapTotalKb === null ? null : Math.round(swapTotalKb / 1024),
      swapFreeMb: swapFreeKb === null ? null : Math.round(swapFreeKb / 1024),
    };
  } catch (_e) {
    return null;
  }
}

// Per-pid RSS in MiB, or null when the process is gone / unreadable.
export function sampleHostRssMb(pid) {
  if (!pid) return null;
  try {
    const status = readFileSync('/proc/' + pid + '/status', 'utf8');
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (!m) return null;
    return Math.round(Number(m[1]) / 1024);
  } catch (_e) {
    return null;
  }
}

// Per-pid *footprint* in MiB: resident set PLUS whatever the kernel pushed into
// swap. The 2026-11-16 postmortem: the host's VmRSS sat at 1.0GB (below the
// 1238MB kill line) while VmSwap held another 2.2GB — a 3.17GB working set that
// the RSS-only guard therefore never saw, and every page load had to fault it
// back in from a full swap file (health checks answered in 8-10s, the renderer's
// 30s startup channel timed out). Swap used by a process is memory this machine
// no longer has; counting it is what makes the guard fire.
export function sampleHostFootprintMb(pid) {
  if (!pid) return null;
  try {
    const status = readFileSync('/proc/' + pid + '/status', 'utf8');
    const rss = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (!rss) return null;
    const swap = status.match(/^VmSwap:\s+(\d+)\s+kB/m);
    const rssMb = Math.round(Number(rss[1]) / 1024);
    const swapMb = swap ? Math.round(Number(swap[1]) / 1024) : 0;
    return { rssMb, swapMb, footprintMb: rssMb + swapMb };
  } catch (_e) {
    return null;
  }
}

// Build parent->children map from /proc/<pid>/stat in a single sweep.
function scanProcChildren() {
  const kids = new Map();
  let names;
  try { names = readdirSync('/proc'); } catch (_e) { return kids; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let stat;
    try { stat = readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch (_e) { continue; }
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    const f = stat.slice(close + 2).split(' ');
    const ppid = Number(f[1]) || 0;
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  return kids;
}

// Host footprint PLUS full descendant subtree (zcode-cli + MCP children).
// In 4.x the host itself sits at ~470MB while 7 workspace zcode-cli processes
// and their MCP children consume 5+ GB; sampling only the host pid left the
// guard completely blind to the real memory hog.
export function sampleHostTreeFootprintMb(pid, kidsIndex = null) {
  const self = sampleHostFootprintMb(pid);
  if (!self) return null;
  const kids = kidsIndex || scanProcChildren();
  let treeRssMb = self.rssMb;
  let treeSwapMb = self.swapMb;
  let childCount = 0;
  const queue = [...(kids.get(pid) || [])];
  const seen = new Set([pid]);
  while (queue.length > 0 && childCount < 1024) {
    const cur = queue.shift();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const f = sampleHostFootprintMb(cur);
    if (f) {
      treeRssMb += f.rssMb;
      treeSwapMb += f.swapMb;
      childCount++;
    }
    for (const next of kids.get(cur) || []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  const treeFootprintMb = treeRssMb + treeSwapMb;
  return {
    rssMb: self.rssMb,
    swapMb: self.swapMb,
    footprintMb: self.footprintMb,
    treeRssMb,
    treeSwapMb,
    treeFootprintMb,
    childCount,
    childrenFootprintMb: Math.max(0, treeFootprintMb - self.footprintMb),
  };
}

// Turn the ratio config into the absolute numbers used for decisions, for the
// machine we are actually running on. `base` is RAM for host RSS (swap does not
// hold a process's RSS) and RAM+swap for the free-memory floor (a box can be
// out of memory with swap in play). Explicit *_MB overrides win; otherwise the
// bigger of the ratio and the floor is used.
export function resolveMemoryThresholds(cfg, system) {
  const pick = (override, floor, pct, baseMb) => {
    if (Number.isFinite(override)) return override;
    const scaled = Number.isFinite(baseMb) && baseMb > 0 ? Math.round(baseMb * pct) : 0;
    return Math.max(floor, scaled);
  };
  const ramMb = system && Number.isFinite(system.memTotalMb) ? system.memTotalMb : null;
  const swapMb = system && Number.isFinite(system.swapTotalMb) ? system.swapTotalMb : 0;
  const totalMb = ramMb === null ? null : ramMb + (Number.isFinite(swapMb) ? swapMb : 0);
  return {
    ramMb,
    totalMb,
    warnRssMb: pick(cfg.warnRssMbOverride, cfg.warnRssMbFloor, cfg.warnRssPct, ramMb),
    killRssMb: pick(cfg.killRssMbOverride, cfg.killRssMbFloor, cfg.killRssPct, ramMb),
    hardRssMb: pick(cfg.hardRssMbOverride, cfg.hardRssMbFloor, cfg.hardRssPct, ramMb),
    treeWarnMb: pick(cfg.treeWarnMbOverride, cfg.treeWarnMbFloor ?? 2048, cfg.treeWarnPct ?? 0.20, ramMb),
    minAvailMb: pick(cfg.minAvailMbOverride, cfg.minAvailMbFloor, cfg.availPct, totalMb),
    softAvailMb: pick(cfg.softAvailMbOverride, cfg.softAvailMbFloor, cfg.softAvailPct, totalMb),
  };
}

// Which host pids exist under this server. `sessions` entries are the host
// children the reaper already knows about; httpRelays may share the same child.
export function collectHostPids(sessions, httpRelays) {
  const pids = new Set();
  try {
    if (sessions && typeof sessions.values === 'function') {
      for (const s of sessions.values()) {
        if (s && !s.closed && s.child && s.child.exitCode === null && s.child.pid) pids.add(s.child.pid);
      }
    }
    if (httpRelays && typeof httpRelays.values === 'function') {
      for (const e of httpRelays.values()) {
        const s = e && e.session;
        if (s && !s.closed && s.child && s.child.exitCode === null && s.child.pid) pids.add(s.child.pid);
      }
    }
  } catch (_e) { /* observability must never throw */ }
  return [...pids];
}

// Pure decision function (unit-tested offline).
//   state = { hosts:[{pid,rssMb,swapMb?,footprintMb?}], memAvailableMb,
//             swapFreeMb, now, lastReclaimAt, lastWarnAt }
//   thresholds = resolved { warnRssMb, killRssMb, minAvailMb, hardRssMb,
//                           softAvailMb } + { cooldownMs, warnRepeatMs }
// Returns { action: 'none'|'warn'|'reclaim', pid, reason, hostRssMb,
//           hostSwapMb, hostFootprintMb }.
// Decisions compare the FOOTPRINT (RSS + swap, when known) against the same
// thresholds — see sampleHostFootprintMb for why RSS alone under-reports.
export function decideMemoryAction(state, thresholds) {
  const withFp = (h) => (h && Number.isFinite(h.footprintMb) ? h.footprintMb : (h ? h.rssMb : null));
  const withTreeFp = (h) => (h && Number.isFinite(h.treeFootprintMb) ? h.treeFootprintMb : withFp(h));
  const hosts = (state.hosts || []).filter((h) => h && Number.isFinite(withFp(h)) && withFp(h) > 0);
  const none = {
    action: 'none', pid: null, reason: '',
    hostRssMb: 0, hostSwapMb: 0, hostFootprintMb: 0,
    hostTreeFootprintMb: 0, hostChildCount: 0, treePressure: false,
  };
  if (hosts.length === 0) return none;

  const biggest = hosts.reduce((a, b) => (withFp(b) > withFp(a) ? b : a));
  const biggestTree = hosts.reduce((a, b) => (withTreeFp(b) > withTreeFp(a) ? b : a));
  const fpMb = withFp(biggest);
  const rssMb = Number.isFinite(biggest.rssMb) ? biggest.rssMb : fpMb;
  const swapMb = Number.isFinite(biggest.swapMb) ? biggest.swapMb : Math.max(0, fpMb - rssMb);
  const treeFpMb = withTreeFp(biggestTree);
  const treeSelfFpMb = withFp(biggestTree);
  const childrenFpMb = Math.max(0, treeFpMb - treeSelfFpMb);
  const childCount = Number.isFinite(biggestTree.childCount) ? biggestTree.childCount : 0;
  const label = 'host footprint=' + fpMb + 'MB (rss ' + rssMb + ' + swap ' + swapMb + ')';
  const memAvailableMb = state.memAvailableMb;
  const swapFreeMb = Number.isFinite(state.swapFreeMb) ? state.swapFreeMb : 0;
  const freeMb = Number.isFinite(memAvailableMb) ? memAvailableMb + swapFreeMb : null;
  const now = Number.isFinite(state.now) ? state.now : Date.now();
  const lastReclaimAt = Number.isFinite(state.lastReclaimAt) ? state.lastReclaimAt : 0;
  const lastWarnAt = Number.isFinite(state.lastWarnAt) ? state.lastWarnAt : 0;
  const sysKnown = freeMb !== null;
  const cooling = lastReclaimAt > 0 && now - lastReclaimAt < thresholds.cooldownMs;
  const treeWarnMb = Number.isFinite(thresholds.treeWarnMb) ? thresholds.treeWarnMb : 2048;
  // Signal to the caller that idle child processes (zcode-cli + MCPs) should be
  // pruned proactively — surgical child reaping, never nuking a live host.
  const treePressure = (childCount > 0 && treeFpMb >= treeWarnMb)
    || (sysKnown && freeMb < thresholds.softAvailMb && childCount > 0 && childrenFpMb >= 512);
  const out = (action, reason, target = biggest) => {
    const tFp = withFp(target);
    const tRss = Number.isFinite(target.rssMb) ? target.rssMb : tFp;
    const tSwap = Number.isFinite(target.swapMb) ? target.swapMb : Math.max(0, tFp - tRss);
    return {
      action, pid: target.pid, reason,
      hostRssMb: tRss, hostSwapMb: tSwap, hostFootprintMb: tFp,
      hostTreeFootprintMb: withTreeFp(target),
      hostChildCount: Number.isFinite(target.childCount) ? target.childCount : 0,
      treePressure,
    };
  };

  // 1) The box is short of memory (incl. swap) and this host is big: reclaim
  //    now. A host already this large is the reason memory is short; the
  //    alternative is minutes of thrashing for every client.
  if (!cooling && sysKnown && freeMb <= thresholds.minAvailMb && fpMb >= thresholds.killRssMb) {
    return out('reclaim', 'free memory ' + freeMb + 'MB (avail ' + memAvailableMb + ' + swap ' + swapFreeMb +
      ') <= floor ' + thresholds.minAvailMb + 'MB and ' + label);
  }

  // 2) A single host is absurdly large while memory is already tight. Covers
  //    the case where free memory is still reclaimable but the host keeps
  //    growing: waiting for the floor risks the same thrash.
  if (!cooling && sysKnown && fpMb >= thresholds.hardRssMb && freeMb < thresholds.softAvailMb) {
    return out('reclaim', label + ' >= hard cap ' + thresholds.hardRssMb +
      'MB with free ' + freeMb + 'MB < ' + thresholds.softAvailMb + 'MB');
  }

  // 3) Log-only warning (never kills): either the host itself or its full
  //    process tree (zcode-cli + MCPs) crossed its warning line.
  if (fpMb >= thresholds.warnRssMb && now - lastWarnAt >= thresholds.warnRepeatMs) {
    return out('warn', label + ' >= warn ' + thresholds.warnRssMb + 'MB' +
      (childCount > 0 ? '; tree=' + treeFpMb + 'MB (' + childCount + ' children)' : '') +
      (sysKnown ? '; free=' + freeMb + 'MB' : ''));
  }
  if (childCount > 0 && treeFpMb >= treeWarnMb && now - lastWarnAt >= thresholds.warnRepeatMs) {
    return out('warn', 'host tree footprint=' + treeFpMb + 'MB (self ' + treeSelfFpMb + 'MB + ' +
      childCount + ' children ' + childrenFpMb + 'MB) >= tree warn ' + treeWarnMb + 'MB' +
      (sysKnown ? '; free=' + freeMb + 'MB' : ''), biggestTree);
  }

  return { ...none, hostTreeFootprintMb: treeFpMb, hostChildCount: childCount, treePressure };
}

// Guard instance used by src/server.mjs. Injectable readers keep it testable.
export function createMemoryGuard({
  getHosts,
  sysReader = sampleSystemMemory,
  rssReader = null,
  footprintReader = null,
  selfReader = null,
  includeTree = false,
  now = Date.now,
  config = memoryGuardConfig(),
} = {}) {
  const state = {
    lastWarnAt: 0,
    lastReclaimAt: 0,
    lastReason: '',
    lastAction: 'none',
    reclaims: 0,
    warns: 0,
    lastTickAt: 0,
    lastHosts: [],
    lastServer: null,
    lastSystem: null,
    lastThresholds: null,
    lastTreePressure: false,
  };

  function snapshot() {
    const sys = state.lastSystem;
    const totalMb = sys && Number.isFinite(sys.memTotalMb)
      ? sys.memTotalMb + (Number.isFinite(sys.swapTotalMb) ? sys.swapTotalMb : 0) : null;
    const freeMb = sys && Number.isFinite(sys.memAvailableMb)
      ? sys.memAvailableMb + (Number.isFinite(sys.swapFreeMb) ? sys.swapFreeMb : 0) : null;
    return {
      enabled: config.enabled,
      intervalMs: config.intervalMs,
      // resolved for THIS machine (ratios applied); *_Pct describe the policy
      ratios: {
        availPct: config.availPct, softAvailPct: config.softAvailPct,
        warnRssPct: config.warnRssPct, killRssPct: config.killRssPct, hardRssPct: config.hardRssPct,
        treeWarnPct: config.treeWarnPct ?? 0.20,
      },
      thresholds: state.lastThresholds,
      machine: sys ? {
        ramMb: sys.memTotalMb, swapMb: sys.swapTotalMb, totalMb,
        memAvailableMb: sys.memAvailableMb, swapFreeMb: sys.swapFreeMb, freeMb,
        freePct: totalMb ? Math.round((freeMb / totalMb) * 1000) / 10 : null,
      } : null,
      sampleAt: state.lastTickAt || null,
      server: state.lastServer,
      hosts: state.lastHosts,
      treePressure: state.lastTreePressure,
      lastAction: state.lastAction,
      lastReason: state.lastReason,
      lastReclaimAt: state.lastReclaimAt || null,
      reclaims: state.reclaims,
      warns: state.warns,
    };
  }

  // One sampling pass. Returns the decision (also recorded in snapshot()).
  // `onReclaim({pid, reason, hostRssMb, thresholds})` is called for reclaim
  // decisions only.
  function tick(onReclaim) {
    if (!config.enabled) return { action: 'none', pid: null, reason: 'disabled', hostRssMb: 0, treePressure: false };
    const t = now();
    let hosts = [];
    try {
      const pids = typeof getHosts === 'function' ? getHosts() : [];
      const kidsIndex = !footprintReader && !rssReader && includeTree && pids.length > 0 ? scanProcChildren() : null;
      // Footprint (RSS + swap) by default; when includeTree is true, also walk
      // the host's descendant tree (zcode-cli + MCP children).
      const read = footprintReader
        || (rssReader
          ? (pid) => { const v = rssReader(pid); return Number.isFinite(v) ? { rssMb: v, swapMb: 0, footprintMb: v } : null; }
          : (includeTree ? (pid) => sampleHostTreeFootprintMb(pid, kidsIndex) : sampleHostFootprintMb));
      hosts = pids.map((pid) => {
        const f = read(pid);
        if (!f || !Number.isFinite(f.rssMb)) return null;
        const swapMb = Number.isFinite(f.swapMb) ? f.swapMb : 0;
        const footprintMb = Number.isFinite(f.footprintMb) ? f.footprintMb : f.rssMb + swapMb;
        const entry = { pid, rssMb: f.rssMb, swapMb, footprintMb };
        if (Number.isFinite(f.treeFootprintMb)) {
          entry.treeRssMb = Number.isFinite(f.treeRssMb) ? f.treeRssMb : f.rssMb;
          entry.treeSwapMb = Number.isFinite(f.treeSwapMb) ? f.treeSwapMb : swapMb;
          entry.treeFootprintMb = f.treeFootprintMb;
          entry.childCount = Number.isFinite(f.childCount) ? f.childCount : 0;
        }
        return entry;
      }).filter(Boolean);
    } catch (_e) { hosts = []; }
    let srv = null;
    try {
      const rf = selfReader || (includeTree ? () => sampleHostFootprintMb(process.pid) : null);
      if (rf) {
        const f = rf();
        if (f && Number.isFinite(f.rssMb)) {
          srv = { pid: process.pid, rssMb: f.rssMb, swapMb: f.swapMb || 0, footprintMb: f.footprintMb || f.rssMb };
        }
      }
    } catch (_e) { srv = null; }
    const system = sysReader();
    const thresholds = resolveMemoryThresholds(config, system);
    state.lastTickAt = t;
    state.lastServer = srv;
    state.lastHosts = hosts.map((h) => ({ ...h }));
    state.lastSystem = system;
    state.lastThresholds = thresholds;
    const decision = decideMemoryAction({
      hosts,
      memAvailableMb: system ? system.memAvailableMb : null,
      swapFreeMb: system ? system.swapFreeMb : null,
      now: t, lastReclaimAt: state.lastReclaimAt, lastWarnAt: state.lastWarnAt,
    }, { ...config, ...thresholds });
    state.lastAction = decision.action;
    state.lastTreePressure = !!decision.treePressure;
    if (decision.action !== 'none') state.lastReason = decision.reason;
    if (decision.action === 'warn') {
      state.warns++;
      state.lastWarnAt = t;
    }
    if (decision.action === 'reclaim') {
      state.reclaims++;
      state.lastReclaimAt = t;
      try {
        if (typeof onReclaim === 'function') onReclaim({ ...decision, thresholds });
      } catch (_e) { /* the caller's kill path must not break the guard */ }
    }
    return decision;
  }

  return { tick, snapshot, config };
}
