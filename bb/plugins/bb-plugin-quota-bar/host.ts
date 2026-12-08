// Runs on every machine. Reads the per-request token usage that Claude Code
// (~/.claude/projects/**/*.jsonl) and Codex (~/.codex/sessions/**/*.jsonl)
// write locally, so the server can estimate the API-price equivalent of the
// subscription windows and of each thread. Files are append-only JSONL; each
// one is read incrementally from the last offset and the parsed requests stay
// in memory for as long as the worker lives.
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract, type SessionRow, type UsageRow } from "./contract.js";

type Provider = "anthropic" | "openai";

interface RequestUsage {
  provider: Provider;
  /** Claude Code session id, or Codex root session id. */
  session: string;
  model: string;
  fast: boolean;
  ts: number;
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

interface FileState {
  provider: Provider;
  size: number;
  offset: number;
  /** Requests keyed by API message/response id (repeated lines overwrite). */
  requests: Map<string, RequestUsage>;
  // Codex files written before `token_usage_record` existed only carry
  // cumulative `token_count` events; those are used when a file has no records.
  hasCodexRecords: boolean;
  codexModel: string;
  codexSession: string;
  codexFallback: Map<string, RequestUsage>;
}

const CHUNK_BYTES = 8 * 1024 * 1024;

const files = new Map<string, FileState>();
let scanning: Promise<void> | null = null;

/** Deduplicated requests, rebuilt after a scan that read anything new. */
let index: { requests: RequestUsage[]; bySession: Map<string, RequestUsage[]> } | null = null;

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

function claudeRoot(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
}

function codexRoot(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

async function listJsonl(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
}

function parseClaudeLine(line: string, state: FileState): void {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let row: { type?: unknown; timestamp?: unknown; requestId?: unknown; sessionId?: unknown; message?: Record<string, unknown> };
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  const message = row.message;
  if (row.type !== "assistant" || message === undefined || message === null) return;
  const usage = message.usage as Record<string, unknown> | undefined;
  const model = str(message.model);
  if (usage === undefined || usage === null || model === "" || model.startsWith("<")) return;
  const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
  const id = str(message.id) || str(row.requestId);
  if (!Number.isFinite(ts) || id === "") return;
  const creation = usage.cache_creation as Record<string, unknown> | undefined;
  const write1h = num(creation?.ephemeral_1h_input_tokens);
  const writeTotal = num(usage.cache_creation_input_tokens);
  state.requests.set(id, {
    provider: "anthropic",
    // Each line names the session that made the request: history a fork
    // copies into a new file keeps its original session id.
    session: str(row.sessionId),
    model,
    fast: usage.speed === "fast",
    ts,
    input: num(usage.input_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m: Math.max(0, writeTotal - write1h),
    cacheWrite1h: write1h,
    output: num(usage.output_tokens),
  });
}

function codexUsage(session: string, model: string, ts: number, usage: Record<string, unknown>): RequestUsage {
  // OpenAI counts cached tokens inside input_tokens; output includes reasoning.
  const input = num(usage.input_tokens);
  const cached = Math.min(input, num(usage.cached_input_tokens));
  return {
    provider: "openai",
    session,
    model,
    fast: false,
    ts,
    input: input - cached,
    cacheRead: cached,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    output: num(usage.output_tokens),
  };
}

function parseCodexLine(line: string, state: FileState): void {
  const isRecord = line.includes('"token_usage_record"');
  const isOther =
    !isRecord && (line.includes('"turn_context"') || line.includes('"token_count"') || line.includes('"session_meta"'));
  if (!isRecord && !isOther) return;
  let row: { type?: unknown; timestamp?: unknown; payload?: Record<string, unknown> };
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  const payload = row.payload;
  if (payload === undefined || payload === null) return;
  if (row.type === "session_meta") {
    // Subagent rollouts (reviews, delegated tasks) name their root session.
    state.codexSession = str(payload.session_id) || str(payload.id) || state.codexSession;
    return;
  }
  if (row.type === "turn_context") {
    if (typeof payload.model === "string") state.codexModel = payload.model;
    return;
  }
  const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
  if (row.type === "token_usage_record") {
    state.hasCodexRecords = true;
    state.codexFallback.clear();
    const id = str(payload.response_id);
    const usage = payload.usage as Record<string, unknown> | undefined;
    const model = str(payload.model) || state.codexModel;
    if (id === "" || !usage || !Number.isFinite(ts)) return;
    state.requests.set(id, codexUsage(str(payload.session_id) || state.codexSession, model, ts, usage));
    return;
  }
  if (row.type === "event_msg" && payload.type === "token_count" && !state.hasCodexRecords) {
    const info = payload.info as Record<string, unknown> | null | undefined;
    const last = info?.last_token_usage as Record<string, unknown> | undefined;
    const total = info?.total_token_usage as Record<string, unknown> | undefined;
    if (!last || !total || !Number.isFinite(ts) || state.codexModel === "") return;
    // Codex repeats the same token_count; the cumulative total identifies it.
    state.codexFallback.set(
      `total:${num(total.total_tokens)}`,
      codexUsage(state.codexSession, state.codexModel, ts, last),
    );
  }
}

async function readAppended(path: string, state: FileState): Promise<void> {
  const handle = await open(path, "r");
  try {
    let carry = Buffer.alloc(0);
    let position = state.offset;
    while (position < state.size) {
      const length = Math.min(CHUNK_BYTES, state.size - position);
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const buffer =
        carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const lastNewline = buffer.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        carry = buffer;
        continue;
      }
      const text = buffer.toString("utf8", 0, lastNewline);
      carry = buffer.subarray(lastNewline + 1);
      for (const line of text.split("\n")) {
        if (state.provider === "anthropic") parseClaudeLine(line, state);
        else parseCodexLine(line, state);
      }
    }
    // An unterminated last line may still be mid-write: reread it next time.
    state.offset = position - carry.length;
  } finally {
    await handle.close();
  }
}

async function scan(): Promise<void> {
  const roots: Array<[Provider, string]> = [
    ["anthropic", join(claudeRoot(), "projects")],
    ["openai", join(codexRoot(), "sessions")],
    ["openai", join(codexRoot(), "archived_sessions")],
  ];
  const seen = new Set<string>();
  let changed = false;
  for (const [provider, root] of roots) {
    for (const path of await listJsonl(root)) {
      let info;
      try {
        info = await stat(path);
      } catch {
        continue;
      }
      seen.add(path);
      let state = files.get(path);
      if (state === undefined || info.size < state.offset) {
        state = {
          provider,
          size: 0,
          offset: 0,
          requests: new Map(),
          hasCodexRecords: false,
          codexModel: "",
          codexSession: "",
          codexFallback: new Map(),
        };
        files.set(path, state);
        changed = true;
      }
      if (info.size === state.size) continue;
      state.size = info.size;
      changed = true;
      try {
        await readAppended(path, state);
      } catch {
        // Unreadable right now (permissions, deleted mid-scan): try next time.
      }
    }
  }
  for (const path of files.keys()) {
    if (!seen.has(path)) {
      files.delete(path);
      changed = true;
    }
  }
  if (changed || index === null) index = buildIndex();
}

function buildIndex(): NonNullable<typeof index> {
  // A forked or resumed session can copy earlier requests into a new file;
  // dedupe by API request id across all files.
  const byId = new Map<string, RequestUsage>();
  for (const [path, state] of files) {
    for (const [id, request] of state.requests) if (!byId.has(id)) byId.set(id, request);
    if (!state.hasCodexRecords) {
      for (const [id, request] of state.codexFallback) byId.set(`${path}#${id}`, request);
    }
  }
  const requests = [...byId.values()];
  const bySession = new Map<string, RequestUsage[]>();
  for (const request of requests) {
    if (request.session === "") continue;
    const list = bySession.get(request.session);
    if (list === undefined) bySession.set(request.session, [request]);
    else list.push(request);
  }
  return { requests, bySession };
}

async function refresh(): Promise<NonNullable<typeof index>> {
  // One scan at a time; concurrent callers share it.
  scanning ??= scan().finally(() => {
    scanning = null;
  });
  await scanning;
  return index ?? buildIndex();
}

/** Sum requests into rows keyed by `group(request)` plus provider/model/fast. */
function sumInto<Row extends { provider: Provider; model: string; fast: boolean; counts: UsageRow["counts"] }>(
  rows: Map<string, Row>,
  groupKey: string,
  request: RequestUsage,
  create: () => Row,
): void {
  const key = `${groupKey}\u0000${request.provider}\u0000${request.model}\u0000${request.fast}`;
  let row = rows.get(key);
  if (row === undefined) {
    row = create();
    rows.set(key, row);
  }
  row.counts.input += request.input;
  row.counts.cacheRead += request.cacheRead;
  row.counts.cacheWrite5m += request.cacheWrite5m;
  row.counts.cacheWrite1h += request.cacheWrite1h;
  row.counts.output += request.output;
}

const zero = () => ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 });

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async tokenUsage({ windows }) {
      const { requests } = await refresh();
      const rows = new Map<string, UsageRow>();
      for (const window of windows) {
        for (const request of requests) {
          if (request.ts < window.startMs) continue;
          sumInto(rows, window.key, request, () => ({
            windowKey: window.key,
            provider: request.provider,
            model: request.model,
            fast: request.fast,
            counts: zero(),
          }));
        }
      }
      return { rows: [...rows.values()] };
    },

    async sessionUsage({ sessionIds }) {
      const { bySession } = await refresh();
      const rows = new Map<string, SessionRow>();
      for (const sessionId of new Set(sessionIds)) {
        for (const request of bySession.get(sessionId) ?? []) {
          sumInto(rows, sessionId, request, () => ({
            sessionId,
            provider: request.provider,
            model: request.model,
            fast: request.fast,
            counts: zero(),
          }));
        }
      }
      return { rows: [...rows.values()] };
    },
  },
});
