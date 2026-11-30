import { SidecarApp } from 'sidecar_sdk';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const BRAIN_ROOT = resolve(join(homedir(), '.gemini', 'antigravity', 'brain'));

export function parsePositiveIntEnv(name, fallback, env = process.env) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = Math.floor(Number(raw));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const BASE_SYSTEM_TOKENS = parsePositiveIntEnv('CONTEXT_MONITOR_BASE_TOKENS', 12_000);
const MAX_LIMIT = parsePositiveIntEnv('CONTEXT_MONITOR_MAX_LIMIT', 1_000_000);
const REC_LIMIT = parsePositiveIntEnv('CONTEXT_MONITOR_REC_LIMIT', 200_000);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOP_LEVEL_CACHE_TTL_MS = 5_000;
const TOP_LEVEL_FETCH_TIMEOUT_MS = 1_500;
const READ_CHUNK_SIZE = 256 * 1024;
const MAX_TRANSCRIPT_CACHE_SIZE = 30;

let knownTopLevelIds = new Set();
let lastTopLevelFetchMs = 0;
let topLevelFetchInFlight = null;
const parsedTranscriptCache = new Map();

function isInsideRoot(targetPath, rootPrefix) {
  if (process.platform === 'win32') {
    return targetPath.toLowerCase().startsWith(rootPrefix.toLowerCase());
  }
  return targetPath.startsWith(rootPrefix);
}

/**
 * Validates that a conversation ID is a strict UUID (normalized to lowercase)
 * and that the canonical (realpath) transcript path stays strictly inside
 * brainRoot (Path Traversal + symlink/junction escape defense).
 */
export function resolveSafeTranscriptPath(conversationId, brainRoot = BRAIN_ROOT) {
  if (typeof conversationId !== 'string') return null;
  const normalizedId = conversationId.trim().toLowerCase();
  if (!UUID_RE.test(normalizedId)) return null;

  const rootResolved = resolve(brainRoot);
  const rootPrefix = rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep;
  const candidate = resolve(
    rootResolved,
    normalizedId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!isInsideRoot(candidate, rootPrefix)) return null;
  if (!existsSync(candidate)) return null;

  try {
    const realRoot = realpathSync(rootResolved);
    const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    const realCandidate = realpathSync(candidate);
    if (!isInsideRoot(realCandidate, realRootPrefix)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Adaptive token estimator that distinguishes non-ASCII (Korean/CJK)
 * from ASCII (English/code/JSON) characters for better multilingual accuracy.
 */
export function estimateTokens(str) {
  if (!str) return 0;
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) nonAscii++;
  }
  const ascii = str.length - nonAscii;
  return Math.round(nonAscii / 1.8 + ascii / 4.0);
}

/**
 * Refreshes top-level conversation IDs from Antigravity's local Language
 * Server ConversationService/ListConversations endpoint (which excludes
 * subagents and swarm workers) with a short timeout and negative-cache
 * cooldown so failures never hammer the server.
 */
export function refreshTopLevelConversations() {
  if (topLevelFetchInFlight) return topLevelFetchInFlight;

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return Promise.resolve(knownTopLevelIds);

  lastTopLevelFetchMs = Date.now();
  topLevelFetchInFlight = (async () => {
    try {
      const res = await fetch(
        `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
          },
          body: JSON.stringify({ pageSize: 50, includeArchived: false }),
          signal: AbortSignal.timeout(TOP_LEVEL_FETCH_TIMEOUT_MS),
        }
      );
      if (res.ok) {
        const data = await res.json();
        const conversations = Array.isArray(data?.conversations) ? data.conversations : [];
        const ids = new Set();
        for (const conv of conversations) {
          const id = typeof conv?.id === 'string' ? conv.id.trim().toLowerCase() : '';
          if (id && UUID_RE.test(id)) {
            ids.add(id);
          }
        }
        knownTopLevelIds = ids;
      }
    } catch {
      // Gracefully keep cached top-level IDs (or empty offline fallback) on timeout/error
    } finally {
      lastTopLevelFetchMs = Date.now();
      topLevelFetchInFlight = null;
    }
    return knownTopLevelIds;
  })();

  return topLevelFetchInFlight;
}

/**
 * Stale-while-revalidate accessor: returns cached top-level IDs immediately
 * so /api/stats is never blocked by Language Server latency, while triggering
 * a background refresh once the cooldown window elapses.
 */
export function getKnownTopLevelIds() {
  const now = Date.now();
  if (now - lastTopLevelFetchMs >= TOP_LEVEL_CACHE_TTL_MS && !topLevelFetchInFlight) {
    void refreshTopLevelConversations();
  }
  return knownTopLevelIds;
}

/**
 * Lists recent conversations from brainRoot. When topLevelIds is populated
 * (from ListConversations), restricts results strictly to top-level
 * conversations so background subagents/swarm workers never hijack
 * auto-tracking. Falls back to all valid UUIDs only when topLevelIds is empty.
 */
export function listRecentConversations(
  brainRoot = BRAIN_ROOT,
  topLevelIds = knownTopLevelIds
) {
  if (!existsSync(brainRoot)) return [];
  let names;
  try {
    names = readdirSync(brainRoot);
  } catch {
    return [];
  }

  const filterByTopLevel = topLevelIds && topLevelIds.size > 0;
  const entries = [];
  const seen = new Set();
  for (const name of names) {
    const normalizedId = name.toLowerCase();
    if (seen.has(normalizedId)) continue;
    if (filterByTopLevel && !topLevelIds.has(normalizedId)) continue;
    const logPath = resolveSafeTranscriptPath(normalizedId, brainRoot);
    if (!logPath) continue;
    try {
      const st = statSync(logPath);
      seen.add(normalizedId);
      entries.push({
        id: normalizedId,
        mtimeMs: st.mtimeMs,
        updatedAt: st.mtime.toISOString(),
        sizeBytes: st.size,
      });
    } catch {
      // Skip unreadable or concurrently deleted entries
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(0, 20);
}

function createTranscriptState(st) {
  return {
    offset: 0,
    partialBuf: Buffer.alloc(0),
    ino: st.ino,
    birthtimeMs: st.birthtimeMs,
    mtimeMs: st.mtimeMs,
    size: 0,
    userTokensEst: 0,
    modelTokensEst: 0,
    toolTokensEst: 0,
    checkpointTokensEst: 0,
    totalSteps: 0,
    activeSteps: 0,
    compactCount: 0,
    latestApiInput: 0,
    latestApiCache: 0,
    latestApiOutput: 0,
    stats: null,
  };
}

function applyTranscriptLine(state, trimmed, { allowFallbackOnError = true } = {}) {
  if (!trimmed) return;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    if (!allowFallbackOnError) return;
    state.totalSteps++;
    state.activeSteps++;
    state.toolTokensEst += estimateTokens(trimmed);
    return;
  }

  state.totalSteps++;
  const contentStr = typeof obj.content === 'string' ? obj.content : '';
  const toolStr = obj.tool_calls ? JSON.stringify(obj.tool_calls) : '';

  // Detect /compact checkpoint: reset active context window counters
  if (
    obj.type === 'CHECKPOINT' ||
    (obj.source === 'SYSTEM' && contentStr.includes('Resuming from a compaction'))
  ) {
    state.userTokensEst = 0;
    state.modelTokensEst = 0;
    state.toolTokensEst = 0;
    state.checkpointTokensEst = estimateTokens(contentStr);
    state.activeSteps = 1;
    state.compactCount++;
    state.latestApiInput = 0;
    state.latestApiCache = 0;
    state.latestApiOutput = 0;
    return;
  }

  state.activeSteps++;

  if (typeof obj.input_tokens === 'number' && obj.input_tokens > 0) {
    state.latestApiInput = obj.input_tokens;
    state.latestApiCache = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0;
    state.latestApiOutput = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
  }

  if (obj.source === 'USER_EXPLICIT' || obj.type === 'USER_INPUT') {
    state.userTokensEst += estimateTokens(contentStr);
  } else if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE') {
    state.modelTokensEst += estimateTokens(contentStr) + estimateTokens(toolStr);
  } else {
    state.toolTokensEst += estimateTokens(contentStr) + estimateTokens(toolStr);
  }
}

function computeStatsFromState(state, st, { baseSystemTokens, maxLimit, recLimit }) {
  // Include a complete trailing JSON line without mutating committed offset state
  let view = state;
  if (state.partialBuf.length > 0) {
    const trailing = state.partialBuf.toString('utf-8').trim();
    if (trailing) {
      view = { ...state };
      applyTranscriptLine(view, trailing, { allowFallbackOnError: false });
    }
  }

  let systemTokens = baseSystemTokens + view.checkpointTokensEst;
  let userTokens = view.userTokensEst;
  let modelTokens = view.modelTokensEst;
  let toolTokens = view.toolTokensEst;

  const estimatedTotal = Math.max(1, systemTokens + userTokens + modelTokens + toolTokens);
  const exactTotal = view.latestApiInput + view.latestApiCache + view.latestApiOutput;
  const isExact = exactTotal > 0;

  // Prefer exact API-reported token count when available after the latest checkpoint
  const totalTokens = isExact ? exactTotal : estimatedTotal;

  if (isExact) {
    systemTokens = Math.min(systemTokens, totalTokens);
    const nonSysActual = Math.max(0, totalTokens - systemTokens);
    const nonSysEst = Math.max(1, userTokens + modelTokens + toolTokens);
    const scale = nonSysActual / nonSysEst;
    userTokens = Math.min(nonSysActual, Math.round(userTokens * scale));
    modelTokens = Math.min(nonSysActual - userTokens, Math.round(modelTokens * scale));
    toolTokens = Math.max(0, nonSysActual - userTokens - modelTokens);
  }

  const cacheReadTokens = view.latestApiCache;
  const cacheHitPct =
    isExact && cacheReadTokens > 0
      ? Number(
          ((cacheReadTokens / Math.max(1, view.latestApiInput + cacheReadTokens)) * 100).toFixed(1)
        )
      : null;

  return {
    steps: view.activeSteps,
    totalSteps: view.totalSteps,
    compactCount: view.compactCount,
    fileBytes: st.size,
    updatedAt: st.mtime.toISOString(),
    isExact,
    cacheReadTokens,
    cacheHitPct,
    totalTokens,
    systemTokens,
    userTokens,
    modelTokens,
    toolTokens,
    sysSharePct: Number(((systemTokens / totalTokens) * 100).toFixed(1)),
    usrSharePct: Number(((userTokens / totalTokens) * 100).toFixed(1)),
    mdlSharePct: Number(((modelTokens / totalTokens) * 100).toFixed(1)),
    tlSharePct: Number(((toolTokens / totalTokens) * 100).toFixed(1)),
    pct1M: Number(((totalTokens / maxLimit) * 100).toFixed(1)),
    pct200K: Number(((totalTokens / recLimit) * 100).toFixed(1)),
    maxLimit,
    recLimit,
  };
}

/**
 * Incrementally parses transcript.jsonl from the last read byte offset.
 * Resets to offset 0 if the file shrank or its inode/birthtime changed.
 */
export function parseTranscriptStats(
  targetId,
  logPath,
  st,
  {
    baseSystemTokens = BASE_SYSTEM_TOKENS,
    maxLimit = MAX_LIMIT,
    recLimit = REC_LIMIT,
    cache = parsedTranscriptCache,
  } = {}
) {
  const key = targetId.toLowerCase();
  const cached = cache.get(key);

  const sameIdentity =
    cached &&
    cached.ino === st.ino &&
    cached.birthtimeMs === st.birthtimeMs &&
    st.size >= cached.offset;

  if (
    sameIdentity &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.stats
  ) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.stats;
  }

  const state = sameIdentity ? cached : createTranscriptState(st);

  if (st.size > state.offset) {
    let fd = null;
    try {
      fd = openSync(logPath, 'r');
      const chunkBuf = Buffer.allocUnsafe(Math.min(READ_CHUNK_SIZE, st.size - state.offset));
      while (state.offset < st.size) {
        const toRead = Math.min(chunkBuf.length, st.size - state.offset);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, state.offset);
        if (bytesRead <= 0) break;
        state.offset += bytesRead;

        const slice = chunkBuf.subarray(0, bytesRead);
        const combined =
          state.partialBuf.length > 0 ? Buffer.concat([state.partialBuf, slice]) : slice;

        let lineStart = 0;
        let nlIdx = combined.indexOf(0x0a, lineStart);
        while (nlIdx !== -1) {
          let lineEnd = nlIdx;
          if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) {
            lineEnd--;
          }
          const lineStr = combined.subarray(lineStart, lineEnd).toString('utf-8').trim();
          applyTranscriptLine(state, lineStr, { allowFallbackOnError: true });
          lineStart = nlIdx + 1;
          nlIdx = combined.indexOf(0x0a, lineStart);
        }

        state.partialBuf =
          lineStart < combined.length
            ? Buffer.from(combined.subarray(lineStart))
            : Buffer.alloc(0);
      }
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  state.mtimeMs = st.mtimeMs;
  state.size = state.offset;
  state.stats = computeStatsFromState(state, st, { baseSystemTokens, maxLimit, recLimit });

  cache.delete(key);
  if (cache.size >= MAX_TRANSCRIPT_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, state);
  return state.stats;
}

export async function analyzeTranscript(
  conversationId,
  { brainRoot = BRAIN_ROOT, topLevelIds = null } = {}
) {
  const topIds = topLevelIds ?? getKnownTopLevelIds();

  const normalizedReqId =
    typeof conversationId === 'string' ? conversationId.trim().toLowerCase() : '';
  const requestedPath = resolveSafeTranscriptPath(normalizedReqId, brainRoot);

  let targetId = '';
  let logPath = null;
  if (requestedPath) {
    targetId = normalizedReqId;
    logPath = requestedPath;
  } else {
    const recent = listRecentConversations(brainRoot, topIds);
    if (recent[0]) {
      targetId = recent[0].id;
      logPath = resolveSafeTranscriptPath(targetId, brainRoot);
    }
  }

  if (!targetId || !logPath) {
    return {
      errorCode: 'NO_ACTIVE_LOG',
      maxLimit: MAX_LIMIT,
      recLimit: REC_LIMIT,
    };
  }

  let st;
  let stats;
  try {
    st = statSync(logPath);
    stats = parseTranscriptStats(targetId, logPath, st);
  } catch {
    return {
      errorCode: 'NO_ACTIVE_LOG',
      maxLimit: MAX_LIMIT,
      recLimit: REC_LIMIT,
    };
  }

  return {
    conversationId: targetId,
    ...stats,
  };
}

function renderHtmlPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Context Monitor</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      --cm-bg: #0f1117;
      --cm-fg: #e5e7eb;
      --cm-card: rgba(255, 255, 255, 0.04);
      --cm-border: rgba(255, 255, 255, 0.1);
      --c-surface: rgba(128, 128, 128, 0.18);
      --c-help-bg: rgba(128, 128, 128, 0.1);
      --c-emerald: #10b981;
      --c-emerald-text: #34d399;
      --c-emerald-bg: rgba(16, 185, 129, 0.16);
      --c-amber: #f59e0b;
      --c-amber-text: #fbbf24;
      --c-amber-bg: rgba(245, 158, 11, 0.16);
      --c-rose: #f43f5e;
      --c-rose-text: #fb7185;
      --c-rose-bg: rgba(244, 63, 94, 0.16);
      --c-rose-border: rgba(244, 63, 94, 0.35);
      --c-sky: #0ea5e9;
      --c-sky-text: #38bdf8;
      --c-sky-bg: rgba(14, 165, 233, 0.16);
      --c-indigo: #818cf8;
      --c-teal: #2dd4bf;
      --c-muted: #9ca3af;
      --c-muted-text: #9ca3af;
      --c-muted-bg: rgba(156, 163, 175, 0.16);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --cm-bg: #f8fafc;
        --cm-fg: #0f172a;
        --cm-card: rgba(15, 23, 42, 0.03);
        --cm-border: rgba(15, 23, 42, 0.12);
        --c-surface: rgba(100, 116, 139, 0.14);
        --c-help-bg: rgba(100, 116, 139, 0.08);
        --c-emerald: #059669;
        --c-emerald-text: #047857;
        --c-emerald-bg: rgba(5, 150, 105, 0.12);
        --c-amber: #d97706;
        --c-amber-text: #b45309;
        --c-amber-bg: rgba(217, 119, 6, 0.12);
        --c-rose: #e11d48;
        --c-rose-text: #be123c;
        --c-rose-bg: rgba(225, 29, 72, 0.12);
        --c-rose-border: rgba(225, 29, 72, 0.32);
        --c-sky: #0284c7;
        --c-sky-text: #0369a1;
        --c-sky-bg: rgba(2, 132, 199, 0.12);
        --c-indigo: #4f46e5;
        --c-teal: #0d9488;
        --c-muted: #6b7280;
        --c-muted-text: #4b5563;
        --c-muted-bg: rgba(107, 114, 128, 0.14);
      }
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 14px;
      user-select: none;
      -webkit-user-select: none;
      background: var(--background, var(--cm-bg));
      color: var(--foreground, var(--cm-fg));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 14px;
      line-height: 1.4;
    }
    .hidden {
      display: none !important;
    }
    .container {
      max-width: 28rem;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card {
      background: var(--card, var(--cm-card));
      border: 1px solid var(--border, var(--cm-border));
      border-radius: 12px;
      padding: 13px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
    }
    .card-stack {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .bar-bg {
      background: var(--c-surface);
    }
    .row-between {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .row-baseline {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
    }
    .row-center {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .row-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .truncate {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .shrink-0 {
      flex-shrink: 0;
    }
    .tabular {
      font-variant-numeric: tabular-nums;
    }
    .header-row {
      margin-bottom: 4px;
    }
    .title-text {
      font-weight: 600;
      font-size: 13.5px;
      letter-spacing: -0.01em;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.4; }
    }
    @keyframes spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .status-dot {
      width: 9px;
      height: 9px;
      flex-shrink: 0;
      border-radius: 9999px;
      animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
    }
    .dot-emerald { background: var(--c-emerald-text); }
    .dot-amber { background: var(--c-amber-text); }
    .dot-rose { background: var(--c-rose-text); }
    .dot-muted { background: var(--c-muted); animation: none; }
    .dot-loading { background: var(--c-muted); animation: pulse 1.2s ease-in-out infinite; }

    .lang-btn {
      font-size: 11px;
      line-height: 16px;
      font-weight: 500;
      padding: 2px 7px;
      border-radius: 9999px;
      border: none;
      color: inherit;
      opacity: 0.78;
      cursor: pointer;
    }
    .lang-btn:hover {
      opacity: 1;
    }
    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      padding: 0;
      border: none;
      border-radius: 9999px;
      color: inherit;
      font-size: 13px;
      line-height: 1;
      opacity: 0.72;
      cursor: pointer;
      transition: opacity 0.15s ease;
    }
    .icon-btn:hover {
      opacity: 1;
    }
    .icon-btn.spinning {
      animation: spin 0.7s linear infinite;
    }
    .status-badge {
      font-family: inherit;
      font-size: 11.5px;
      line-height: 16px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 9999px;
      border: 1px solid transparent;
      white-space: nowrap;
      transition: opacity 0.15s ease, transform 0.1s ease;
    }
    .status-badge:disabled {
      cursor: default;
      opacity: 1;
    }
    .status-badge.badge-action {
      cursor: pointer;
      border-color: var(--c-rose-border);
    }
    .status-badge.badge-action:hover {
      opacity: 0.88;
    }
    .status-badge.badge-action:active {
      transform: scale(0.97);
    }
    .badge-emerald { background: var(--c-emerald-bg); color: var(--c-emerald-text); }
    .badge-amber { background: var(--c-amber-bg); color: var(--c-amber-text); }
    .badge-rose { background: var(--c-rose-bg); color: var(--c-rose-text); }
    .badge-muted { background: var(--c-muted-bg); color: var(--c-muted-text); }

    .chip {
      font-size: 10.5px;
      line-height: 14px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 9999px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .chip-exact {
      background: var(--c-sky-bg);
      color: var(--c-sky-text);
    }
    .chip-est {
      background: var(--c-muted-bg);
      color: var(--c-muted-text);
    }

    .gauges {
      display: flex;
      flex-direction: column;
      gap: 11px;
      margin-top: 10px;
    }
    .gauge-block {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .gauge-header {
      font-size: 12px;
    }
    .gauge-label-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 0;
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      cursor: pointer;
      text-align: left;
    }
    .gauge-label-btn:hover .help-icon,
    .gauge-label-btn[aria-expanded="true"] .help-icon {
      opacity: 1;
    }
    .muted-75 { opacity: 0.75; }
    .muted-50 { opacity: 0.55; }
    .dotted-underline {
      border-bottom: 1px dotted currentColor;
    }
    .help-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 15px;
      height: 15px;
      border-radius: 9999px;
      font-size: 10px;
      font-weight: 700;
      opacity: 0.68;
      transition: opacity 0.15s ease;
    }
    .pct-lg {
      font-size: 13.5px;
      font-weight: 700;
    }
    .sub-tok {
      opacity: 0.62;
      margin-left: 4px;
      font-size: 11.5px;
    }
    .track {
      width: 100%;
      height: 9px;
      border-radius: 9999px;
      overflow: hidden;
    }
    .fill {
      height: 100%;
      transition: width 0.3s ease, background-color 0.3s ease;
    }
    .fill-sky { background: var(--c-sky); }
    .fill-emerald { background: var(--c-emerald); }
    .fill-amber { background: var(--c-amber); }
    .fill-rose { background: var(--c-rose); }

    .help-panel {
      margin-top: 4px;
      padding: 10px 11px;
      border-radius: 9px;
      font-size: 11.5px;
      line-height: 1.5;
      background: var(--c-help-bg);
      border: 1px solid var(--border, var(--cm-border));
    }
    .tip-title {
      font-weight: 600;
      margin-bottom: 4px;
    }
    .tip-sky { color: var(--c-sky-text); }
    .tip-emerald { color: var(--c-emerald-text); }
    .tip-body {
      margin: 0;
      opacity: 0.88;
    }
    .tip-list {
      margin: 5px 0 0;
      padding-left: 16px;
      opacity: 0.9;
    }
    .tip-list li + li {
      margin-top: 4px;
    }
    .tip-legend {
      margin-top: 7px;
      padding-top: 6px;
      border-top: 1px solid var(--border, var(--cm-border));
      opacity: 0.78;
    }
    .tip-legend code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
    }

    .error-notice {
      margin-top: 10px;
      padding: 7px 9px;
      border-radius: 8px;
      font-size: 11.5px;
      background: var(--c-muted-bg);
      color: var(--c-muted-text);
    }

    .text-xs {
      font-size: 12px;
    }
    .stacked-bar {
      display: flex;
      width: 100%;
      height: 8px;
      border-radius: 9999px;
      overflow: hidden;
    }
    .seg {
      height: 100%;
      min-width: 0;
      transition: width 0.3s ease;
    }
    .seg-sys { background: var(--c-indigo); }
    .seg-usr { background: var(--c-teal); }
    .seg-mdl { background: var(--c-sky); }
    .seg-tl  { background: var(--c-amber); }

    .breakdown-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
    }
    .breakdown-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .row-cat {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      opacity: 0.88;
    }
    .cat-dot {
      width: 8px;
      height: 8px;
      border-radius: 9999px;
      flex-shrink: 0;
    }
    .dot-sys { background: var(--c-indigo); }
    .dot-usr { background: var(--c-teal); }
    .dot-mdl { background: var(--c-sky); }
    .dot-tl  { background: var(--c-amber); }
    .row-metrics {
      display: flex;
      align-items: baseline;
      gap: 10px;
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
    }
    .row-tok {
      opacity: 0.6;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      text-align: right;
    }
    .row-pct {
      font-weight: 600;
      min-width: 44px;
      text-align: right;
    }

    .cache-hit-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid var(--border, var(--cm-border));
      font-size: 11.5px;
    }
    .cache-hit-pill {
      font-size: 11px;
      font-weight: 600;
      padding: 1px 7px;
      border-radius: 9999px;
      background: var(--c-emerald-bg);
      color: var(--c-emerald-text);
      font-variant-numeric: tabular-nums;
    }

    .card-footer {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
      padding-top: 6px;
      border-top: 1px solid var(--border, var(--cm-border));
      font-size: 11px;
    }
  </style>
</head>
<body>
  <div class="container">
    <!-- Card 1: Compact Status Header + Dual Gauges -->
    <div class="card">
      <div class="row-between header-row">
        <div class="row-center">
          <span id="statusDot" class="status-dot dot-loading"></span>
          <span id="convTitleHeader" class="title-text truncate">Context Monitor</span>
        </div>
        <div class="row-actions">
          <button id="langToggle" type="button" class="lang-btn bar-bg" title="Switch language">
            EN
          </button>
          <button id="statusBadge" type="button" class="status-badge badge-muted" disabled>
            Loading...
          </button>
        </div>
      </div>

      <!-- Primary Dual Gauges -->
      <div class="gauges">
        <!-- Max Full Window -->
        <div class="gauge-block">
          <div class="row-baseline gauge-header">
            <button id="helpBtn1M" type="button" class="gauge-label-btn" aria-expanded="false" aria-controls="helpPanel1M">
              <span id="maxLimitLabel" class="muted-75">Max Window (1M)</span>
              <span class="help-icon bar-bg" aria-hidden="true">?</span>
            </button>
            <div class="tabular shrink-0">
              <span id="pct1MText" class="pct-lg">—</span>
              <span id="tokens1MSub" class="sub-tok">(— / 1M)</span>
            </div>
          </div>
          <div class="track bar-bg">
            <div id="bar1M" class="fill fill-sky" style="width: 0%"></div>
          </div>
          <div id="helpPanel1M" class="help-panel hidden">
            <div id="tip1MTitle" class="tip-title tip-sky"></div>
            <p id="tip1MBody" class="tip-body"></p>
          </div>
        </div>

        <!-- Recommended Sweet Spot -->
        <div class="gauge-block">
          <div class="row-baseline gauge-header">
            <button id="helpBtn200K" type="button" class="gauge-label-btn" aria-expanded="false" aria-controls="helpPanel200K">
              <span id="recLimitLabel" class="muted-75 dotted-underline">Sweet Spot (200K)</span>
              <span class="help-icon bar-bg" aria-hidden="true">?</span>
            </button>
            <div class="tabular shrink-0">
              <span id="pct200KText" class="pct-lg">—</span>
              <span id="tokens200KSub" class="sub-tok">(— / 200K)</span>
            </div>
          </div>
          <div class="track bar-bg">
            <div id="bar200K" class="fill fill-emerald" style="width: 0%"></div>
          </div>
          <div id="helpPanel200K" class="help-panel hidden">
            <div id="tip200KTitle" class="tip-title tip-emerald"></div>
            <ul class="tip-list">
              <li id="tip200KItem1"></li>
              <li id="tip200KItem2"></li>
              <li id="tip200KItem3"></li>
            </ul>
            <div id="tip200KLegend" class="tip-legend"></div>
          </div>
        </div>
      </div>

      <div id="errorNotice" class="error-notice hidden" role="status"></div>
    </div>

    <!-- Card 2: Breakdown (Stacked Bar + Fixed 4-Row List + Cache Hit + Footer) -->
    <div class="card card-stack">
      <div class="row-between text-xs">
        <div class="row-center">
          <span data-i18n="breakdownTitle" class="muted-75 truncate">Token Breakdown</span>
          <span id="sourceChip" class="chip chip-est hidden">Est.</span>
        </div>
        <span id="stepCountLabel" class="muted-75 shrink-0 tabular">—</span>
      </div>

      <div class="stacked-bar bar-bg">
        <div id="sysSeg" class="seg seg-sys" style="width: 0%"></div>
        <div id="usrSeg" class="seg seg-usr" style="width: 0%"></div>
        <div id="mdlSeg" class="seg seg-mdl" style="width: 0%"></div>
        <div id="tlSeg" class="seg seg-tl" style="width: 0%"></div>
      </div>

      <div class="breakdown-list">
        <div class="breakdown-row">
          <span class="row-cat">
            <span class="cat-dot dot-sys"></span>
            <span data-i18n="catSystem" class="truncate">System / Summary</span>
          </span>
          <span class="row-metrics">
            <span id="sysTok" class="row-tok">—</span>
            <span id="sysPct" class="row-pct">—</span>
          </span>
        </div>

        <div class="breakdown-row">
          <span class="row-cat">
            <span class="cat-dot dot-usr"></span>
            <span data-i18n="catUser" class="truncate">Your Prompts</span>
          </span>
          <span class="row-metrics">
            <span id="usrTok" class="row-tok">—</span>
            <span id="usrPct" class="row-pct">—</span>
          </span>
        </div>

        <div class="breakdown-row">
          <span class="row-cat">
            <span class="cat-dot dot-mdl"></span>
            <span data-i18n="catModel" class="truncate">Model / Reasoning</span>
          </span>
          <span class="row-metrics">
            <span id="mdlTok" class="row-tok">—</span>
            <span id="mdlPct" class="row-pct">—</span>
          </span>
        </div>

        <div class="breakdown-row">
          <span class="row-cat">
            <span class="cat-dot dot-tl"></span>
            <span data-i18n="catTools" class="truncate">Tools / Logs</span>
          </span>
          <span class="row-metrics">
            <span id="tlTok" class="row-tok">—</span>
            <span id="tlPct" class="row-pct">—</span>
          </span>
        </div>
      </div>

      <div id="cacheHitRow" class="cache-hit-row hidden">
        <span data-i18n="cacheHitLabel" class="muted-75">Cache Hit</span>
        <div class="row-metrics">
          <span id="cacheReadTok" class="row-tok"></span>
          <span id="cacheHitPill" class="cache-hit-pill"></span>
        </div>
      </div>

      <div class="card-footer">
        <span id="updatedTime" class="muted-50"></span>
        <button id="refreshBtn" type="button" class="icon-btn bar-bg" title="Refresh" aria-label="Refresh">↻</button>
      </div>
    </div>
  </div>

  <script>
    const INITIAL_MAX_LIMIT = ${JSON.stringify(MAX_LIMIT)};
    const INITIAL_REC_LIMIT = ${JSON.stringify(REC_LIMIT)};
    const POLL_INTERVAL_MS = 2500;

    // Security note: innerHTML is used ONLY for static I18N markup templates
    // interpolating validated numeric limits (never untrusted conversation text).
    const I18N = {
      en: {
        maxLimitLabel: (maxS) => 'Max Window (' + maxS + ')',
        recLimitLabel: (recS) => 'Sweet Spot (' + recS + ' rec.)',
        tip1MTitle: (maxFull) => '📦 Physical Max Context Window (' + maxFull + ' tokens)',
        tip1MBody: (maxS) => 'Configured maximum context capacity (' + maxS + ' tokens). Useful when analyzing massive logs or entire repositories at once.',
        tip200KTitle: (recS, pct) => '💡 Why is ' + recS + ' (' + pct + '%) the practical sweet spot?',
        tip200KItem1: (recS) => '<b>Long-context pricing/quota tier</b>: Exceeding ' + recS + ' may trigger higher long-context rates or heavier quota consumption depending on the model and plan.',
        tip200KItem2: () => '<b>KV cache expiry impact</b>: After an idle period, server-side KV cache may expire and require re-processing accumulated context tokens.',
        tip200KItem3: (recS) => '<b>Reasoning accuracy &amp; latency</b>: At large context sizes (often around ' + recS + '+), middle-context recall may degrade (&ldquo;Lost in the Middle&rdquo;) and TTFT latency can increase.',
        tip200KLegend: '🟢 ~55% Optimal · 🟡 55–85% Caution · 🔴 85%+ <code>/compact</code> rec.',
        badgeLoading: 'Loading...',
        badgeOptimal: 'Optimal',
        badgeCaution: 'Caution',
        badgeCompact: '📋 /compact',
        copiedCompact: '✓ Copied!',
        copyCompactTitle: 'Click to copy /compact',
        badgeUnavailable: 'Unavailable',
        breakdownTitle: 'Token Breakdown',
        chipExact: 'Exact',
        chipEst: 'Est.',
        chipExactTitle: 'Total uses exact API-reported tokens from the latest turn',
        chipEstTitle: 'Estimated from transcript characters (no API token count yet)',
        cacheHitLabel: 'Cache Hit',
        catSystem: 'System / Summary',
        catUser: 'Your Prompts',
        catModel: 'Model / Reasoning',
        catTools: 'Tools / Logs',
        refreshTitle: 'Refresh now',
        relJustNow: 'Just now',
        relMinAgo: (m) => m + 'm ago',
        relHrAgo: (h) => h + 'h ago',
        relDayAgo: (d) => d + 'd ago',
        tokUnit: 'tok',
        stepsFmt: (n) => n + ' steps',
        compactFmt: (n) => ' · ' + n + ' compact' + (n > 1 ? 's' : ''),
        noLog: 'No active conversation log found.',
        fetchError: (msg) => 'Unable to load stats' + (msg ? ': ' + msg : '.'),
        toggleLabel: '한국어',
        toggleTitle: 'Switch to Korean',
        locale: 'en-US',
      },
      ko: {
        maxLimitLabel: (maxS) => '전체 한도 (' + maxS + ')',
        recLimitLabel: (recS) => '쾌적 구간 (' + recS + ' 권장)',
        tip1MTitle: (maxFull) => '📦 물리적 최대 컨텍스트 한도 (' + maxFull + ' 토큰)',
        tip1MBody: (maxS) => '설정된 최대 컨텍스트 용량(' + maxS + ' 토큰)입니다. 대형 로그나 전체 코드베이스를 통째로 분석할 때 사용합니다.',
        tip200KTitle: (recS, pct) => '💡 왜 ' + recS + '(' + pct + '%)가 실전 쾌적 구간인가요?',
        tip200KItem1: (recS) => '<b>장문 컨텍스트 요금/쿼터 구간</b>: 일반적으로 ' + recS + '를 초과하면 모델이나 요금제에 따라 단가나 쿼터 소모가 커질 수 있습니다.',
        tip200KItem2: () => '<b>KV 캐시 만료 영향</b>: 일정 시간 대화가 중단되면 서버 KV 캐시가 만료되어 누적 토큰을 다시 처리하게 될 수 있습니다.',
        tip200KItem3: (recS) => '<b>추론 정밀도 및 지연</b>: 컨텍스트가 커질수록(일반적으로 ' + recS + ' 부근 이상) 중간 맥락 망각(Lost in the Middle)이나 첫 토큰 응답 지연이 발생할 수 있습니다.',
        tip200KLegend: '🟢 ~55% 쾌적 · 🟡 55~85% 주의 · 🔴 85%+ <code>/compact</code> 권장',
        badgeLoading: '불러오는 중...',
        badgeOptimal: '쾌적',
        badgeCaution: '주의',
        badgeCompact: '📋 /compact',
        copiedCompact: '✓ 복사됨!',
        copyCompactTitle: '클릭하여 /compact 복사',
        badgeUnavailable: '연결 불가',
        breakdownTitle: '세부 토큰 점유율',
        chipExact: '실측',
        chipEst: '추정',
        chipExactTitle: '최근 턴의 API 실측 토큰 합계 기준',
        chipEstTitle: '트랜스크립트 문자 수 기반 추정치',
        cacheHitLabel: '캐시 히트',
        catSystem: '시스템/요약',
        catUser: '내 프롬프트',
        catModel: '모델 응답/추론',
        catTools: '도구/로그',
        refreshTitle: '지금 새로고침',
        relJustNow: '방금 전',
        relMinAgo: (m) => m + '분 전',
        relHrAgo: (h) => h + '시간 전',
        relDayAgo: (d) => d + '일 전',
        tokUnit: '토큰',
        stepsFmt: (n) => n + ' 스텝',
        compactFmt: (n) => ' · 컴팩트 ' + n + '회',
        noLog: '활성화된 대화 로그를 찾을 수 없습니다.',
        fetchError: (msg) => '상태를 불러올 수 없습니다' + (msg ? ': ' + msg : '.'),
        toggleLabel: 'EN',
        toggleTitle: '영어로 전환',
        locale: 'ko-KR',
      },
    };

    function detectInitialLang() {
      try {
        const saved = localStorage.getItem('cm_lang');
        if (saved === 'ko' || saved === 'en') return saved;
      } catch {}
      const nav = (navigator.language || navigator.userLanguage || 'en').toLowerCase();
      return nav.startsWith('ko') ? 'ko' : 'en';
    }

    function formatCompactLimit(n) {
      const val = Number(n);
      if (!Number.isFinite(val) || val <= 0) return '0';
      if (val >= 1000000) {
        const m = val / 1000000;
        return (Number.isInteger(m) ? String(m) : m.toFixed(1).replace(/\\.0$/, '')) + 'M';
      }
      if (val >= 1000) {
        const k = val / 1000;
        return (Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\\.0$/, '')) + 'K';
      }
      return String(Math.floor(val));
    }

    function formatRelativeTime(isoStr, t) {
      if (!isoStr) return { text: '', title: '' };
      const ts = new Date(isoStr).getTime();
      if (!Number.isFinite(ts)) return { text: '', title: '' };
      const exact = new Date(ts).toLocaleString(t.locale);
      const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
      if (diffSec < 45) return { text: t.relJustNow, title: exact };
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return { text: t.relMinAgo(diffMin), title: exact };
      const diffHr = Math.floor(diffMin / 60);
      if (diffHr < 24) return { text: t.relHrAgo(diffHr), title: exact };
      const diffDay = Math.floor(diffHr / 24);
      return { text: t.relDayAgo(diffDay), title: exact };
    }

    const hostConvId = (window.sidecar?.conversationId || '').trim().toLowerCase();
    let currentLang = detectInitialLang();
    let currentMaxLimit = INITIAL_MAX_LIMIT;
    let currentRecLimit = INITIAL_REC_LIMIT;
    let lastData = null;
    let pollTimer = null;
    let reqSeq = 0;
    let copiedFeedbackUntil = 0;
    let copyFeedbackTimer = null;

    const langToggleBtn = document.getElementById('langToggle');
    const statusBadgeBtn = document.getElementById('statusBadge');
    const refreshBtn = document.getElementById('refreshBtn');
    const helpBtn1M = document.getElementById('helpBtn1M');
    const helpPanel1M = document.getElementById('helpPanel1M');
    const helpBtn200K = document.getElementById('helpBtn200K');
    const helpPanel200K = document.getElementById('helpPanel200K');
    const fmt = (n) => Number(n || 0).toLocaleString(I18N[currentLang].locale);

    function updateCompactBadgeText() {
      if (statusBadgeBtn.disabled) return;
      const t = I18N[currentLang];
      statusBadgeBtn.textContent =
        Date.now() < copiedFeedbackUntil ? t.copiedCompact : t.badgeCompact;
      statusBadgeBtn.title = t.copyCompactTitle;
    }

    function applyLimitLabels() {
      const t = I18N[currentLang];
      const maxS = formatCompactLimit(currentMaxLimit);
      const recS = formatCompactLimit(currentRecLimit);
      const recPct = Math.round((currentRecLimit / Math.max(1, currentMaxLimit)) * 100);

      document.getElementById('maxLimitLabel').textContent = t.maxLimitLabel(maxS);
      document.getElementById('recLimitLabel').textContent = t.recLimitLabel(recS);
      document.getElementById('tip1MTitle').textContent = t.tip1MTitle(fmt(currentMaxLimit));
      document.getElementById('tip1MBody').textContent = t.tip1MBody(maxS);
      document.getElementById('tip200KTitle').textContent = t.tip200KTitle(recS, recPct);
      document.getElementById('tip200KItem1').innerHTML = t.tip200KItem1(recS);
      document.getElementById('tip200KItem2').innerHTML = t.tip200KItem2();
      document.getElementById('tip200KItem3').innerHTML = t.tip200KItem3(recS);
      document.getElementById('tip200KLegend').innerHTML = t.tip200KLegend;
    }

    function applyStaticI18n() {
      const t = I18N[currentLang];
      document.documentElement.lang = currentLang;
      langToggleBtn.textContent = t.toggleLabel;
      langToggleBtn.title = t.toggleTitle;
      refreshBtn.title = t.refreshTitle;
      refreshBtn.setAttribute('aria-label', t.refreshTitle);
      document.querySelectorAll('[data-i18n]').forEach((el) => {
        const key = el.getAttribute('data-i18n');
        if (typeof t[key] === 'string') el.textContent = t[key];
      });
      applyLimitLabels();
      updateCompactBadgeText();

      if (!lastData) {
        const maxS = formatCompactLimit(currentMaxLimit);
        const recS = formatCompactLimit(currentRecLimit);
        document.getElementById('statusDot').className = 'status-dot dot-loading';
        statusBadgeBtn.disabled = true;
        statusBadgeBtn.className = 'status-badge badge-muted';
        statusBadgeBtn.textContent = t.badgeLoading;
        statusBadgeBtn.title = '';
        document.getElementById('pct1MText').textContent = '—';
        document.getElementById('tokens1MSub').textContent = '(— / ' + maxS + ')';
        document.getElementById('pct200KText').textContent = '—';
        document.getElementById('tokens200KSub').textContent = '(— / ' + recS + ')';
        document.getElementById('stepCountLabel').textContent = '—';
        document.getElementById('updatedTime').textContent = '';
        document.getElementById('updatedTime').title = '';
      }
    }

    function renderData(d) {
      const t = I18N[currentLang];
      if (d && Number.isFinite(d.maxLimit) && d.maxLimit > 0 && d.maxLimit !== currentMaxLimit) {
        currentMaxLimit = d.maxLimit;
        applyLimitLabels();
      }
      if (d && Number.isFinite(d.recLimit) && d.recLimit > 0 && d.recLimit !== currentRecLimit) {
        currentRecLimit = d.recLimit;
        applyLimitLabels();
      }

      const sourceChip = document.getElementById('sourceChip');
      const cacheHitRow = document.getElementById('cacheHitRow');
      const errorNotice = document.getElementById('errorNotice');

      if (!d || d.error || d.errorCode || typeof d.conversationId !== 'string') {
        copiedFeedbackUntil = 0;
        statusBadgeBtn.disabled = true;
        statusBadgeBtn.className = 'status-badge badge-muted';
        statusBadgeBtn.textContent = t.badgeUnavailable;
        statusBadgeBtn.title = '';
        document.getElementById('statusDot').className = 'status-dot dot-muted';
        sourceChip.classList.add('hidden');
        cacheHitRow.classList.add('hidden');
        errorNotice.textContent =
          d?.errorCode === 'NO_ACTIVE_LOG' ? t.noLog : t.fetchError(d?.error || '');
        errorNotice.classList.remove('hidden');
        return;
      }

      errorNotice.classList.add('hidden');
      errorNotice.textContent = '';

      const maxS = formatCompactLimit(currentMaxLimit);
      const recS = formatCompactLimit(currentRecLimit);

      const pct1M = Number(d.pct1M || 0);
      document.getElementById('pct1MText').textContent = pct1M.toFixed(1) + '%';
      document.getElementById('tokens1MSub').textContent = '(' + fmt(d.totalTokens) + ' / ' + maxS + ')';
      document.getElementById('bar1M').style.width = Math.max(0, Math.min(100, pct1M)) + '%';

      const pctRec = Number(d.pct200K || 0);
      document.getElementById('pct200KText').textContent = pctRec.toFixed(1) + '%';
      document.getElementById('tokens200KSub').textContent = '(' + fmt(d.totalTokens) + ' / ' + recS + ')';
      const bar200 = document.getElementById('bar200K');
      bar200.style.width = Math.max(0, Math.min(100, pctRec)) + '%';

      const dot = document.getElementById('statusDot');
      if (pctRec >= 85) {
        bar200.className = 'fill fill-rose';
        statusBadgeBtn.disabled = false;
        statusBadgeBtn.className = 'status-badge badge-rose badge-action';
        dot.className = 'status-dot dot-rose';
        updateCompactBadgeText();
      } else if (pctRec >= 55) {
        copiedFeedbackUntil = 0;
        bar200.className = 'fill fill-amber';
        statusBadgeBtn.disabled = true;
        statusBadgeBtn.className = 'status-badge badge-amber';
        statusBadgeBtn.textContent = t.badgeCaution;
        statusBadgeBtn.title = '';
        dot.className = 'status-dot dot-amber';
      } else {
        copiedFeedbackUntil = 0;
        bar200.className = 'fill fill-emerald';
        statusBadgeBtn.disabled = true;
        statusBadgeBtn.className = 'status-badge badge-emerald';
        statusBadgeBtn.textContent = t.badgeOptimal;
        statusBadgeBtn.title = '';
        dot.className = 'status-dot dot-emerald';
      }

      // Exact vs Est. chip
      sourceChip.classList.remove('hidden');
      if (d.isExact) {
        sourceChip.className = 'chip chip-exact';
        sourceChip.textContent = t.chipExact;
        sourceChip.title = t.chipExactTitle;
      } else {
        sourceChip.className = 'chip chip-est';
        sourceChip.textContent = t.chipEst;
        sourceChip.title = t.chipEstTitle;
      }

      const compactTag = d.compactCount > 0 ? t.compactFmt(d.compactCount) : '';
      document.getElementById('stepCountLabel').textContent =
        t.stepsFmt(fmt(d.steps)) + compactTag;

      const sysPct = Math.max(0, Math.min(100, Number(d.sysSharePct || 0)));
      const usrPct = Math.max(0, Math.min(100, Number(d.usrSharePct || 0)));
      const mdlPct = Math.max(0, Math.min(100, Number(d.mdlSharePct || 0)));
      const tlPct = Math.max(0, Math.min(100, Number(d.tlSharePct || 0)));

      document.getElementById('sysSeg').style.width = sysPct + '%';
      document.getElementById('usrSeg').style.width = usrPct + '%';
      document.getElementById('mdlSeg').style.width = mdlPct + '%';
      document.getElementById('tlSeg').style.width = tlPct + '%';

      document.getElementById('sysPct').textContent = sysPct.toFixed(1) + '%';
      document.getElementById('sysTok').textContent = fmt(d.systemTokens) + ' ' + t.tokUnit;

      document.getElementById('usrPct').textContent = usrPct.toFixed(1) + '%';
      document.getElementById('usrTok').textContent = fmt(d.userTokens) + ' ' + t.tokUnit;

      document.getElementById('mdlPct').textContent = mdlPct.toFixed(1) + '%';
      document.getElementById('mdlTok').textContent = fmt(d.modelTokens) + ' ' + t.tokUnit;

      document.getElementById('tlPct').textContent = tlPct.toFixed(1) + '%';
      document.getElementById('tlTok').textContent = fmt(d.toolTokens) + ' ' + t.tokUnit;

      // Measured API cache hit rate (no time-based guess)
      if (typeof d.cacheHitPct === 'number' && Number.isFinite(d.cacheHitPct)) {
        cacheHitRow.classList.remove('hidden');
        document.getElementById('cacheReadTok').textContent =
          fmt(d.cacheReadTokens) + ' ' + t.tokUnit;
        document.getElementById('cacheHitPill').textContent = d.cacheHitPct.toFixed(1) + '%';
      } else {
        cacheHitRow.classList.add('hidden');
      }

      const rel = formatRelativeTime(d.updatedAt, t);
      const updatedEl = document.getElementById('updatedTime');
      updatedEl.textContent = rel.text;
      updatedEl.title = rel.title;
    }

    function bindHelpToggle(btn, panel) {
      btn.addEventListener('click', () => {
        const expanded = btn.getAttribute('aria-expanded') === 'true';
        btn.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        panel.classList.toggle('hidden', expanded);
      });
    }

    async function copyCompactCommand() {
      if (statusBadgeBtn.disabled) return;
      const text = '/compact';
      let copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {}
      }
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.top = '-9999px';
          ta.style.left = '-9999px';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          copied = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {
          copied = false;
        }
      }
      if (copied) {
        copiedFeedbackUntil = Date.now() + 1500;
        updateCompactBadgeText();
        if (copyFeedbackTimer !== null) clearTimeout(copyFeedbackTimer);
        copyFeedbackTimer = setTimeout(() => {
          copyFeedbackTimer = null;
          copiedFeedbackUntil = 0;
          updateCompactBadgeText();
        }, 1500);
      }
    }

    function clearPollTimer() {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    }

    function scheduleNextPoll() {
      clearPollTimer();
      if (document.hidden) return;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        refresh();
      }, POLL_INTERVAL_MS);
    }

    bindHelpToggle(helpBtn1M, helpPanel1M);
    bindHelpToggle(helpBtn200K, helpPanel200K);
    statusBadgeBtn.addEventListener('click', copyCompactCommand);
    refreshBtn.addEventListener('click', () => refresh());

    langToggleBtn.addEventListener('click', () => {
      currentLang = currentLang === 'ko' ? 'en' : 'ko';
      try { localStorage.setItem('cm_lang', currentLang); } catch {}
      applyStaticI18n();
      if (lastData) renderData(lastData);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        clearPollTimer();
      } else {
        refresh();
      }
    });

    async function refresh() {
      clearPollTimer();
      const seq = ++reqSeq;
      refreshBtn.classList.add('spinning');
      try {
        const fetchFn = window.sidecar?.fetch
          ? window.sidecar.fetch
          : (url, opts) =>
              fetch(url, {
                ...opts,
                headers: { 'Content-Type': 'application/json', ...(opts?.headers || {}) },
              });
        const res = await fetchFn('/api/stats', {
          method: 'POST',
          body: JSON.stringify({ conversationId: hostConvId || '' }),
        });
        let d = null;
        try {
          d = await res.json();
        } catch {
          d = null;
        }
        if (seq !== reqSeq) return;
        if (!res.ok || !d || d.error || d.errorCode) {
          const errState = {
            errorCode: d?.errorCode || (!res.ok ? 'HTTP_ERROR' : 'API_ERROR'),
            error: d?.error || (!res.ok ? 'HTTP ' + res.status : 'Invalid response'),
            maxLimit: d?.maxLimit,
            recLimit: d?.recLimit,
          };
          lastData = errState;
          renderData(errState);
          return;
        }
        lastData = d;
        renderData(d);
      } catch (e) {
        if (seq !== reqSeq) return;
        console.error(e);
        const errState = {
          errorCode: 'NETWORK_ERROR',
          error: e?.message || 'Request failed',
        };
        lastData = errState;
        renderData(errState);
      } finally {
        if (seq === reqSeq) {
          refreshBtn.classList.remove('spinning');
          if (!document.hidden) {
            scheduleNextPoll();
          }
        }
      }
    }

    applyStaticI18n();
    if (!document.hidden) {
      refresh();
    }
  </script>
</body>
</html>`;
}

export function startServer() {
  const app = new SidecarApp();

  app.api(
    '/api/stats',
    async (data) => {
      return await analyzeTranscript(data?.conversationId || '');
    },
    'POST'
  );

  app.page('/', () => renderHtmlPage());

  // Warm top-level conversation ID cache asynchronously without blocking server startup
  void refreshTopLevelConversations();

  return app.run();
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  startServer();
}
