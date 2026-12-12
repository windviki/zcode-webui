// Idle "agent CLI" reaper — the shim-side answer to a vendor leak.
//
// What leaks: in ZCode 4.x the official host spawns one persistent `zcode-cli`
// app-server per workspace (300-550MB each, depth 1 under `zcode-host`) with no
// `idleTimeoutMs` on the main workspace lane. Once a turn runs, `zcode-cli`
// also spawns 6-7 MCP servers (~1.25GB per workspace). Visiting 7 workspaces
// over a day leaves ~5.3GB of idle `zcode-cli` + MCP children resident/swapped
// for the entire lifetime of `zcode-host`.
//
// What we can safely do from the outside: terminate *verifiably idle* `zcode-cli`
// processes under `zcode-host`. Verified in official 4.2 `chunk-CT5CTCKE.js`:
// each `zcode-cli` runs in its own process group (`PGID === PID`); when it exits
// from SIGTERM, `zcode-host` cleanly removes it from `processesByWorkspaceKey`,
// cleans up any remaining process-group children (MCPs), and respawns a fresh
// `zcode-cli` on demand when that workspace is used again.
//
// Safety rules (ALL must hold for a candidate pid):
//   * descendant of a host root, depth >= minDepth (default 1; NEVER depth 0 = host)
//   * comm is in commAllow (exact "zcode-cli" only — never shells/tools/MCPs directly)
//   * not in protectedPids, and its cwd (if known) is not in protectedWorkspaces
//   * alive longer than minAgeMs
//   * CPU rate below maxIdleCpuPct for the whole idle window (4.2's 60s
//     memory_sample timer burns ~1-2 jiffies/min = ~0.02% CPU, which broke the
//     old strict `cpu === prev.cpu` check; real turns burn far more)
//   * its entire subtree is idle too AND contains NO non-MCP child processes
//     (any bash/zsh/sh/python/node/sleep tool child protects the `zcode-cli`
//     unconditionally, even at 0 CPU)
//
// Env (server side): ZCODE_WEBUI_PROC_REAPER=off|dry-run|on (default on),
// ZCODE_WEBUI_PROC_REAPER_MIN_AGE_MS (5min), _IDLE_MS (10min detached),
// _ATTACHED_IDLE_MS (20min while views attached; 0 disables attached reaping),
// _MAX_PER_TICK (8), _MIN_DEPTH (1), _MAX_IDLE_CPU_PCT (0.25).

const DEFAULTS = {
  minDepth: 1,
  minAgeMs: 5 * 60 * 1000,
  idleMs: 10 * 60 * 1000,
  attachedIdleMs: 20 * 60 * 1000,
  maxPerTick: 8,
  // exact comm allowlist: the vendor's agent app-server only. `zcode-node-repl`
  // is a tool/MCP runtime; we never kill it directly — reaping its idle parent
  // `zcode-cli` lets zcode-cli / zcode-host shut down its MCP pool cleanly.
  commAllow: ['zcode-cli'],
  // Official/known MCP server children that an idle zcode-cli may legitimately
  // keep open. ANY descendant outside this set (e.g. zsh, bash, sh, python,
  // sleep, node tool, subagent) is treated as an active tool/job and protects
  // the parent zcode-cli unconditionally.
  mcpCommPrefixes: ['zcode-mcp-', 'zcode-node-repl'],
  mcpCmdlinePattern: /(?:^|[\s/\\_-])mcp(?:[\s]|$)/i,
  // Require non-MCP child check by default (can be disabled in tests if needed)
  protectNonMcpChildren: true,
  // Idle CPU rate threshold (% of one CPU core). 0.25% = 15 jiffies/min at
  // USER_HZ=100, comfortably above 4.2's ~1-3 jiffies/min memory_sample timer
  // and well below active LLM/tool execution. Set 0 for strict zero-tick mode.
  maxIdleCpuPct: 0.25,
  cpuHz: 100,   // USER_HZ on x86_64/arm64 Linux
};

export function isKnownMcpChild(proc, cfg = DEFAULTS) {
  if (!proc) return false;
  const comm = String(proc.comm || '');
  const prefixes = cfg.mcpCommPrefixes || DEFAULTS.mcpCommPrefixes;
  for (const pfx of prefixes) {
    if (comm.startsWith(pfx)) return true;
  }
  const cmdline = typeof proc.cmdline === 'string' ? proc.cmdline : '';
  if (cmdline && cfg.mcpCmdlinePattern && cfg.mcpCmdlinePattern.test(cmdline)) {
    return true;
  }
  return false;
}

export function createAgentProcReaper(options = {}) {
  // undefined must NOT override a default (an env var that is unset would
  // otherwise erase minDepth and let the reaper consider the host itself).
  const cfg = { ...DEFAULTS };
  for (const [k, v] of Object.entries(options)) if (v !== undefined && v !== null) cfg[k] = v;
  // hard safety invariants: NEVER depth 0 (the host itself); at least 1 per tick.
  cfg.minDepth = Math.max(1, Number(cfg.minDepth) || DEFAULTS.minDepth);
  cfg.maxPerTick = Math.max(1, Number(cfg.maxPerTick) || DEFAULTS.maxPerTick);
  cfg.minAgeMs = Math.max(0, Number(cfg.minAgeMs) || DEFAULTS.minAgeMs);
  cfg.idleMs = Math.max(1000, Number(cfg.idleMs) || DEFAULTS.idleMs);
  cfg.attachedIdleMs = Number.isFinite(Number(cfg.attachedIdleMs))
    ? (Number(cfg.attachedIdleMs) <= 0 ? 0 : Math.max(1000, Number(cfg.attachedIdleMs)))
    : DEFAULTS.attachedIdleMs;
  cfg.maxIdleCpuPct = Number.isFinite(Number(cfg.maxIdleCpuPct)) && Number(cfg.maxIdleCpuPct) >= 0
    ? Number(cfg.maxIdleCpuPct)
    : DEFAULTS.maxIdleCpuPct;

  // pid -> { cpu, start, seenAt, firstAt, lastChangeAt, idleBaseCpu, lastReapedAt }
  // pruned every tick and reset on start-time mismatch so a recycled pid is
  // never judged on another process's history.
  const state = new Map();
  const stats = {
    ticks: 0, reaped: 0, lastReapedAt: 0, lastPids: [],
    lastCandidates: 0, lastProtected: 0, lastReason: '',
  };
  const history = [];   // [{at, pids, candidates, reason}] for /api/health + logs

  function prune(live, now) {
    for (const [pid, s] of state) {
      if (!live.has(pid)) { state.delete(pid); continue; }
      // a pid that has been invisible for > 3x idle window is stale bookkeeping
      const windowRef = Math.max(cfg.idleMs, cfg.attachedIdleMs || cfg.idleMs);
      if (now - s.seenAt > windowRef * 3) state.delete(pid);
    }
  }

  // Build parent->children and BFS from the roots. Returns Map(pid -> { depth, root }).
  function walkRoots(snapshot, roots) {
    const kids = new Map();
    for (const [pid, p] of snapshot) {
      if (!kids.has(p.ppid)) kids.set(p.ppid, []);
      kids.get(p.ppid).push(pid);
    }
    const info = new Map();
    const queue = [];
    for (const r of roots) {
      if (!snapshot.has(r)) continue;      // host already gone
      info.set(r, { depth: 0, root: r });
      queue.push(r);
    }
    while (queue.length) {
      const pid = queue.shift();
      const cur = info.get(pid);
      for (const c of kids.get(pid) || []) {
        if (info.has(c)) continue;
        info.set(c, { depth: cur.depth + 1, root: cur.root });
        queue.push(c);
      }
    }
    return { info, kids };
  }

  // Update CPU idle tracking for one live process. A tiny periodic heartbeat
  // (<= maxIdleCpuPct of a core, e.g. 4.2's 60s memory_sample timer) does NOT
  // reset lastChangeAt; sustained or bursty CPU above the threshold DOES.
  function updateProcState(pid, p, now) {
    const prev = state.get(pid);
    const start = p.start || 0;
    if (!prev || (prev.start && start && prev.start !== start) || p.cpu < prev.cpu) {
      state.set(pid, {
        cpu: p.cpu, start, seenAt: now, firstAt: now,
        lastChangeAt: now, idleBaseCpu: p.cpu, lastReapedAt: 0,
      });
      return;
    }
    const deltaCpu = p.cpu - prev.cpu;
    const dtSec = Math.max(0, (now - prev.seenAt) / 1000);
    let busy = false;
    if (deltaCpu > 0) {
      if (cfg.maxIdleCpuPct <= 0) {
        busy = true;
      } else {
        // Per-tick allowance + cumulative window allowance so a slow drip just
        // under the per-tick floor cannot mask continuous moderate work.
        const maxTickJiffies = dtSec > 0
          ? Math.max(2, (dtSec * cfg.cpuHz * cfg.maxIdleCpuPct) / 100)
          : 0;
        const winSec = Math.max(1, (now - prev.lastChangeAt) / 1000);
        const maxWinJiffies = Math.max(2, (winSec * cfg.cpuHz * cfg.maxIdleCpuPct) / 100) + 2;
        const winDelta = p.cpu - prev.idleBaseCpu;
        if (deltaCpu > maxTickJiffies || winDelta > maxWinJiffies) {
          busy = true;
        }
      }
    }
    prev.cpu = p.cpu;
    prev.seenAt = now;
    if (busy) {
      prev.lastChangeAt = now;
      prev.idleBaseCpu = p.cpu;
    }
  }

  // A subtree is safe & idle only when:
  //   1) every descendant is known, observed for the idle window, and CPU-idle
  //      for the full effectiveIdleMs;
  //   2) every child/descendant (other than the candidate zcode-cli itself) is
  //      a known idle MCP server (unless protectNonMcpChildren is false) AND
  //      is not in protectedPids AND is not freshly spawned.
  function subtreeIdle(snapshot, pid, now, kidsIndex, effectiveIdleMs, uptimeSec, protectedPids) {
    const stack = [pid];
    let seen = 0;
    while (stack.length) {
      const cur = stack.pop();
      if (protectedPids && protectedPids.has(cur)) return false;
      const s = state.get(cur);
      const snap = snapshot.get(cur);
      if (!snap || !s) return false;                     // unknown process: be conservative
      if (now - s.firstAt < effectiveIdleMs) return false;
      if (now - s.lastChangeAt < effectiveIdleMs) return false;
      if (cur !== pid) {
        if (cfg.protectNonMcpChildren && !isKnownMcpChild(snap, cfg)) {
          return false;                                  // active tool shell / job / subagent
        }
        const kidAgeMs = uptimeSec > 0 && snap.start > 0 ? (uptimeSec - snap.start / cfg.cpuHz) * 1000 : Infinity;
        if (!(kidAgeMs >= cfg.minAgeMs)) return false;   // freshly spawned descendant
      }
      seen++;
      if (seen > 512) return false;                      // absurd subtree: refuse
      for (const c of kidsIndex.get(cur) || []) stack.push(c);
    }
    return true;
  }

  function tick({
    snapshot,
    roots,
    rootIdleMs = null,
    protectedPids = null,
    protectedWorkspaces = null,
    uptimeSec,
    now = Date.now(),
    dryRun = false,
    kill = null,
  } = {}) {
    stats.ticks++;
    if (!snapshot || snapshot.size === 0 || !Array.isArray(roots) || roots.length === 0) {
      stats.lastReason = 'no-roots';
      return { pids: [], candidates: 0, protectedCount: 0, reason: 'no-roots' };
    }
    prune(snapshot, now);

    for (const [pid, p] of snapshot) {
      updateProcState(pid, p, now);
    }

    const { info, kids: kidsIndex } = walkRoots(snapshot, roots);
    const candidates = [];
    let protectedCount = 0;

    for (const [pid, meta] of info) {
      const d = meta.depth;
      if (d < cfg.minDepth) continue;
      const p = snapshot.get(pid);
      if (!p) continue;
      if (!cfg.commAllow.includes(String(p.comm || ''))) continue;

      const rootWindow = rootIdleMs && rootIdleMs.has(meta.root)
        ? rootIdleMs.get(meta.root)
        : cfg.idleMs;
      if (!(rootWindow > 0)) { protectedCount++; continue; }

      if (protectedPids && protectedPids.has(pid)) { protectedCount++; continue; }
      if (protectedWorkspaces && p.cwd && protectedWorkspaces.has(p.cwd)) { protectedCount++; continue; }

      const ageMs = uptimeSec > 0 && p.start > 0 ? (uptimeSec - p.start / cfg.cpuHz) * 1000 : Infinity;
      if (!(ageMs >= cfg.minAgeMs)) continue;
      const s = state.get(pid);
      if (!s) continue;
      if (s.lastReapedAt && now - s.lastReapedAt < 30000) continue; // already signaled recently
      if (now - s.firstAt < rootWindow) continue;      // not observed long enough
      if (now - s.lastChangeAt < rootWindow) continue; // burned CPU inside the window
      if (now - s.seenAt > 2000) continue;             // vanished this tick
      if (!subtreeIdle(snapshot, pid, now, kidsIndex, rootWindow, uptimeSec, protectedPids)) {
        protectedCount++;
        continue;
      }
      candidates.push({ pid, depth: d, ageMs: Math.round(ageMs), cpu: p.cpu, cwd: p.cwd || '' });
    }

    // shallowest first, and never both a node and its descendant
    candidates.sort((a, b) => a.depth - b.depth || a.pid - b.pid);
    const picked = [];
    const covered = new Set();
    for (const c of candidates) {
      if (covered.has(c.pid)) continue;
      // mark the whole subtree as covered
      const stack = [c.pid];
      while (stack.length) {
        const cur = stack.pop();
        if (covered.has(cur)) continue;
        covered.add(cur);
        for (const kid of kidsIndex.get(cur) || []) stack.push(kid);
      }
      picked.push(c);
      if (picked.length >= cfg.maxPerTick) break;
    }

    stats.lastCandidates = candidates.length;
    stats.lastProtected = protectedCount;
    if (picked.length === 0) {
      stats.lastReason = 'nothing-idle';
      return { pids: [], candidates: 0, protectedCount, reason: 'nothing-idle' };
    }

    const pids = picked.map((c) => c.pid);
    stats.lastPids = pids;
    stats.lastReason = dryRun ? 'dry-run' : 'reaped';
    history.push({ at: now, pids: pids.slice(0, cfg.maxPerTick), candidates: candidates.length, protectedCount });
    if (history.length > 20) history.shift();
    if (dryRun) return { pids: [], candidates: candidates.length, protectedCount, wouldReap: pids, picked, dryRun: true };

    let reaped = 0;
    for (const pid of pids) {
      try {
        if (kill) kill(pid, 'SIGTERM');
        else process.kill(pid, 'SIGTERM');
        const st = state.get(pid);
        if (st) st.lastReapedAt = now;
        reaped++;
      } catch (_e) { /* already gone */ }
    }
    stats.reaped += reaped;
    if (reaped > 0) stats.lastReapedAt = now;
    return { pids, picked, candidates: candidates.length, protectedCount, reaped };
  }

  return {
    tick,
    stats,
    history,
    config: cfg,
    // exposed for tests / /api/health
    _state: state,
  };
}
