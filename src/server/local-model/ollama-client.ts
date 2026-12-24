/**
 * Local-model chat client (#1123 M1, ADR-039) — productionized from the M0
 * spike's chat client. That copy is gone: the measurement harness
 * (`probe/local-model-spike/`) now calls THIS client, so a change here changes
 * what is measured.
 *
 * Two transports, normalized to one `{content, toolCalls}` shape so the loop is
 * transport-agnostic:
 *  - "v1":     OpenAI-compatible POST {endpoint}/v1/chat/completions
 *  - "native": Ollama-native       POST {endpoint}/api/chat
 *  For both, one trailing `/v1` in the saved address is dropped first (`baseUrl`).
 *
 * Hardening beyond the spike's client (security review #1123, #2778):
 *  - endpoint comes from config, validated to loopback or a private LAN IP
 *    literal at the fetch boundary (validate-at-use, not just at config time);
 *  - `redirect: "error"` — a 3xx must not be followed off the validated host;
 *  - a mandatory bounded reader caps the response (content-length is untrusted);
 *  - the caller's AbortSignal is honored alongside the per-request timeout;
 *  - error bodies are kept on stderr, never folded into the thrown message that
 *    may later reach the UI (the message carries only the status class);
 *  - why a request failed travels as a tag on the thrown error
 *    ({@link requestFailure}), never as text in its message.
 *
 * No SDK. The request goes through `localOrLanFetch` (`src/shared/loopback-fetch.ts`,
 * #2422, #2778): `baseUrl` leaves the host as loopback (`127.0.0.1` or `[::1]`)
 * or a private LAN IP literal, so it is made with undici's own `fetch` and a
 * private `Agent` and never through an environment proxy (`NODE_USE_ENV_PROXY`
 * / `HTTP_PROXY`), which would otherwise see the prompt and with it the
 * document's text. Web streams for the body.
 */
import { localOrLanFetch } from "../../shared/loopback-fetch.js";
import {
  type LocalModelConfig,
  type LocalModelTransport,
  requestOrigin,
  validateEndpoint,
} from "./config.js";

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema for the args object
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant turns may carry tool calls (echoed back on the next request) */
  tool_calls?: RawToolCall[];
  /** tool-result turns reference the call they answer */
  tool_call_id?: string;
  /** native transport keys tool results by name, not id */
  tool_name?: string;
}

export interface RawToolCall {
  id: string;
  name: string;
  /** parsed args, or null if JSON.parse failed (the loop records the fault) */
  args: Record<string, unknown> | null;
  rawArgs: string;
  parseError?: string;
}

export interface ChatResult {
  content: string;
  toolCalls: RawToolCall[];
  /** raw provider response, for diagnostics */
  raw: unknown;
  latencyMs: number;
}

/** "auto" lets the model decide; a {function} object FORCES that single tool. */
export type ToolChoice = "auto" | "none" | { type: "function"; function: { name: string } };

export interface ChatOpts {
  config: Pick<LocalModelConfig, "endpoint" | "modelId" | "transport" | "apiKey">;
  messages: ChatMessage[];
  tools: ToolSchema[];
  temperature?: number;
  timeoutMs?: number;
  toolChoice?: ToolChoice;
  signal?: AbortSignal;
  /** response size ceiling; a hostile/buggy endpoint can lie about content-length. */
  maxResponseBytes?: number;
  /**
   * When provided (#1123 M1.2), the request streams (`stream:true`) and this is
   * invoked per assistant CONTENT delta as tokens arrive, while `chat()` still
   * returns the SAME accumulated `{content, toolCalls}` shape. Absent → the
   * non-streaming `stream:false` path runs verbatim (byte-identical wire body).
   */
  onContentDelta?: (delta: string) => void;
}

/**
 * Why a request to the local model's server failed, as far as Tandem can tell
 * from WHERE the error arose (#1123, ADR-039 P6), never from its words:
 *  - `unreachable`: the request or the body read did not complete (refused,
 *    reset, dropped mid-stream, or a 3xx refused by `redirect: "error"`);
 *  - `http`: the server answered with a non-2xx status;
 *  - `unreadable`: a 200 whose body was not JSON, or a stream with no valid frame;
 *  - `too-large`: the response passed the byte cap.
 * An error with no tag (a throw from Tandem's own code outside the fetch call
 * and the body reads, a caller's callback, an abort) is none of these, and the
 * collaborator says so generically. Anything the fetch call itself rejects with,
 * other than an abort, is `unreachable`.
 */
export type LocalModelFailure =
  | { kind: "unreachable" }
  | { kind: "http"; status: number }
  | { kind: "unreadable" }
  | { kind: "too-large" };

/**
 * The tags. Keyed by the thrown value itself, so a tagged error is thrown
 * unchanged: no wrapper, no new message, the same `TypeError` and `cause` a
 * caller or the measurement harness already matches on.
 */
const failures = new WeakMap<object, LocalModelFailure>();

/** Only an object or a function can key a `WeakMap`; `set` on anything else
 *  would throw a `TypeError` of its own inside the catch and replace `err`. */
function isTaggable(err: unknown): err is object {
  return (typeof err === "object" && err !== null) || typeof err === "function";
}

/** Tag `err` with `failure` and return the same value, for `throw tag(...)`. */
function tag<E>(err: E, failure: LocalModelFailure): E {
  if (isTaggable(err)) failures.set(err, failure);
  return err;
}

/** An abort (the caller's signal or the per-request timeout) is never a
 *  server failure: the loop tells those apart by `name` and its own signal. */
function tagUnlessAbort<E>(err: E, failure: LocalModelFailure): E {
  if (isTaggable(err) && (err as { name?: unknown }).name === "AbortError") return err;
  return tag(err, failure);
}

/** The failure a thrown value was tagged with by this client, if any. */
export function requestFailure(err: unknown): LocalModelFailure | undefined {
  return isTaggable(err) ? failures.get(err) : undefined;
}

/** The rejection handler for a body `reader.read()`: a dropped connection is
 *  tagged `unreachable`. Attached to the read only, never to what consumes it. */
function readFailed(err: unknown): never {
  throw tagUnlessAbort(err, { kind: "unreachable" });
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MB

let callCounter = 0;
function nextId(): string {
  callCounter += 1;
  return `call_${callCounter}`;
}

function parseArgs(raw: unknown): {
  args: Record<string, unknown> | null;
  rawArgs: string;
  parseError?: string;
} {
  if (raw == null) return { args: {}, rawArgs: "" };
  if (typeof raw === "object") {
    // native transport already gives an object
    return { args: raw as Record<string, unknown>, rawArgs: JSON.stringify(raw) };
  }
  const rawArgs = String(raw);
  try {
    return { args: JSON.parse(rawArgs), rawArgs };
  } catch (err) {
    return { args: null, rawArgs, parseError: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The `fetch` every chat request is posted with: `localOrLanFetch` (#2422,
 * #2778), so prompts to loopback or private LAN servers never go through an
 * environment proxy.
 *
 * Swappable for ONE reason: the local-model measurement harness
 * (`probe/local-model-spike/`) observes the shipped client's traffic with its
 * fetch tap and scripts responses for its fingerprint, and it used to do both by
 * replacing `globalThis.fetch`, which this client no longer calls. It now wraps
 * what {@link localModelFetchForHarness} returns, so a measured request still
 * leaves through `localOrLanFetch`. Nothing in `src/` outside this file names
 * the setter, and here `clientFetch` is assigned only by its declaration and
 * the setter (`tests/server/local-model/client-fetch-seam.test.ts`); the seam
 * test forbids the global `fetch` in `src/server` outside its allowlist and its
 * written limits.
 */
let clientFetch: typeof fetch = localOrLanFetch;

/** The `fetch` the client currently posts with (measurement harness only). */
export function localModelFetchForHarness(): typeof fetch {
  return clientFetch;
}

/**
 * Replace the `fetch` the client posts with; `null` puts `localOrLanFetch` back.
 * Measurement harness only: a wrapper must end in the `fetch` it wrapped.
 */
export function setLocalModelFetchForHarness(next: typeof fetch | null): void {
  clientFetch = next ?? localOrLanFetch;
}

/** Read a Response body to text with a hard byte ceiling, then return the text. */
async function readBoundedText(res: Response, capBytes: number): Promise<string> {
  const body = res.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(readFailed);
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > capBytes) {
          await reader.cancel().catch(() => {});
          throw tag(new Error(`local model response exceeded ${capBytes}-byte cap`), {
            kind: "too-large",
          });
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * POST JSON to a validated loopback or private LAN URL with timeout + abort,
 * then hand the OK response to `consume`. Single-sources the outbound-security
 * contract — `redirect:"error"`, the dual-signal (caller + timeout) abort
 * merge, and the body-free HTTP-error redaction (the body is never logged,
 * thrown or tagged: only the status is, #1123 item 31) — so the streaming
 * (`fetchStream`) and non-streaming (`postJson`) callers can never drift. The
 * timeout timer is held across `consume` (a streamed read must run under it), so
 * the deadline bounds the whole request+read, not just the connect.
 */
async function postLoopback<T>(
  url: string,
  payload: unknown,
  opts: { timeoutMs: number; signal?: AbortSignal; apiKey?: string },
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  // Serialized before anything else, so a throw here is Tandem's own and is
  // never tagged as the server's (and leaves no timer behind).
  const body = JSON.stringify(payload);
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), opts.timeoutMs);
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutCtrl.signal])
    : timeoutCtrl.signal;
  try {
    const init: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body,
      // A redirect to another host would defeat the allowlist — never follow.
      redirect: "error",
      signal,
    };
    let res: Response;
    try {
      // `localOrLanFetch` (above), never the global `fetch`: under Node's
      // environment proxy that would send this local/LAN request, prompt and
      // all, through the proxy (#2422, #2778).
      res = await clientFetch(url, init);
    } catch (err) {
      throw tagUnlessAbort(err, { kind: "unreachable" });
    }
    if (!res.ok) {
      // The body is drained (bounded) so the connection is released, and then
      // dropped: no log line, thrown message or tag carries any of its text
      // (#1123 item 31, F4) — an endpoint's error body can echo the prompt,
      // which is document text, into `tandem.log`. Only the status is logged;
      // the thrown message carries only the status too.
      await readBoundedText(res, 4096).catch(() => "");
      console.error(
        `[local-model] endpoint answered HTTP ${res.status}; the response body is not logged.`,
      );
      throw tag(new Error(`local model endpoint returned HTTP ${res.status}`), {
        kind: "http",
        status: res.status,
      });
    }
    return await consume(res);
  } finally {
    clearTimeout(timer);
  }
}

/** POST JSON to a validated loopback or private LAN URL with timeout + abort + bounded read. */
async function postJson(
  url: string,
  payload: unknown,
  opts: { timeoutMs: number; maxResponseBytes: number; signal?: AbortSignal; apiKey?: string },
): Promise<unknown> {
  return postLoopback(url, payload, opts, async (res) => {
    const text = await readBoundedText(res, opts.maxResponseBytes);
    try {
      return JSON.parse(text);
    } catch {
      // A 200 with a non-JSON body (a reverse-proxy HTML page, an NDJSON stream
      // from a server ignoring stream:false) is a distinct fault from a network
      // error — surface it as its own message so the loop doesn't bucket it as a
      // generic "error". Body-free on purpose: the raw text is a third-party
      // payload and a V8 parse error can embed a source snippet.
      throw tag(new Error("local model returned a non-JSON response"), { kind: "unreadable" });
    }
  });
}

function toOpenAITools(tools: ToolSchema[]): unknown[] {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function buildV1Body(
  model: string,
  messages: ChatMessage[],
  tools: ToolSchema[],
  temperature: number,
  toolChoice: ToolChoice,
  stream: boolean,
): unknown {
  return {
    model,
    messages: messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls
        ? {
            tool_calls: m.tool_calls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: tc.rawArgs || JSON.stringify(tc.args ?? {}) },
            })),
          }
        : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    })),
    ...(tools.length ? { tools: toOpenAITools(tools), tool_choice: toolChoice } : {}),
    stream,
    temperature,
  };
}

function buildNativeBody(
  model: string,
  messages: ChatMessage[],
  tools: ToolSchema[],
  temperature: number,
  stream: boolean,
): unknown {
  return {
    model,
    messages: messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls
        ? {
            tool_calls: m.tool_calls.map((tc) => ({
              function: { name: tc.name, arguments: tc.args ?? {} },
            })),
          }
        : {}),
      ...(m.tool_name ? { tool_name: m.tool_name } : {}),
    })),
    tools: toOpenAITools(tools),
    stream,
    options: { temperature },
  };
}

/**
 * Build the request base from the VALIDATED URL, never the raw endpoint string.
 *
 * #1295 L5: trimming trailing slashes off the raw string leaves any query or
 * fragment attached, so `http://127.0.0.1:11434#f` became
 * `http://127.0.0.1:11434#f/v1/chat/completions`, which `fetch` re-parses as
 * path `/`. Not an SSRF — the authority is fixed before any `?` or `#`, so it
 * still connects to loopback — but the request silently goes to the wrong path
 * and fails in the generic "non-JSON response" bucket. Reassembling from
 * `origin` + `pathname` drops both components structurally.
 *
 * #1295 L4: `localhost` passes validation by literal string match, and `fetch`
 * would then resolve it independently — validate-by-name-then-connect-by-name
 * is precisely the shape that rebinds. Substituting the address here makes the
 * checked value and the connected value the same thing, so the loopback
 * guarantee rests on an address rather than on RFC 6761 goodwill.
 *
 * #1123 Decision L3: one trailing `/v1` is dropped, because LM Studio and
 * other OpenAI-compatible servers document their address with it and the v1
 * transport appends its own (`http://localhost:1234/v1` used to post to
 * `/v1/v1/chat/completions`). Only the PATH changes, after validation and
 * after the trailing-slash trim; exactly `/v1`, case-sensitive, once, and only
 * when the `/` before it is not itself preceded by `/` (so `//v1` is kept).
 * The saved address and `validateEndpoint` are untouched, and both transports
 * build from here.
 */
function baseUrl(validated: URL): string {
  let path = validated.pathname.replace(/\/+$/, "");
  if (path.endsWith("/v1") && path.charAt(path.length - 4) !== "/") path = path.slice(0, -3);
  return requestOrigin(validated) + path;
}

// ---------------------------------------------------------------------------
// Streaming (#1123 M1.2) — opt-in via ChatOpts.onContentDelta. Each invariant
// below is a verified silent-failure risk from the pre-code review, not
// boilerplate; see PR #1160's "Streaming transport" section (no tracked
// #1123 plan doc covers M1.2 — #1160's own description is the record).
// ---------------------------------------------------------------------------

interface StreamAccum {
  content: string;
  /** v1: fragmented tool_call args keyed by the delta's OWN `index` (not array
   *  position — else two parallel calls cross-contaminate their argument JSON). */
  v1Tools: Map<number, { id?: string; name?: string; args: string }>;
  /** native: whole tool_call objects (args already an object). */
  nativeTools: { name: string; args: unknown }[];
  /** count of recognized protocol frames; 0 at stream end ⇒ not a real stream
   *  (e.g. a reverse-proxy HTML page) ⇒ the caller throws body-free. */
  validFrames: number;
}

function newStreamAccum(): StreamAccum {
  return { content: "", v1Tools: new Map(), nativeTools: [], validFrames: 0 };
}

/** Process one v1 SSE line. Returns true when the stream is done (`[DONE]`). */
function handleV1Line(
  line: string,
  acc: StreamAccum,
  onContentDelta?: (d: string) => void,
): boolean {
  const t = line.trim();
  if (t === "" || t.startsWith(":")) return false; // blank / SSE keep-alive comment
  if (!t.startsWith("data:")) return false; // unknown framing — skip, don't kill the turn
  const data = t.slice("data:".length).trim();
  if (data === "[DONE]") {
    acc.validFrames += 1;
    return true;
  }
  let parsed: {
    choices?: {
      delta?: {
        content?: string;
        tool_calls?: {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }[];
      };
    }[];
  };
  try {
    parsed = JSON.parse(data);
  } catch {
    // A data: payload that SHOULD be JSON but isn't — an anomaly, not routine.
    // Body-free log + continue (review H2); never swallow a content line as "fine".
    console.error("[local-model] stream: unparseable v1 data frame");
    return false;
  }
  acc.validFrames += 1;
  const delta = parsed.choices?.[0]?.delta;
  if (delta?.content) {
    acc.content += delta.content;
    onContentDelta?.(delta.content);
  }
  if (Array.isArray(delta?.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const idx = typeof tc.index === "number" ? tc.index : 0;
      const entry = acc.v1Tools.get(idx) ?? { args: "" };
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name = tc.function.name;
      if (typeof tc.function?.arguments === "string") entry.args += tc.function.arguments;
      acc.v1Tools.set(idx, entry);
    }
  }
  return false;
}

/** Process one native NDJSON line. Returns true when the stream is done. */
function handleNativeLine(
  line: string,
  acc: StreamAccum,
  onContentDelta?: (d: string) => void,
): boolean {
  const t = line.trim();
  if (t === "") return false;
  let parsed: {
    message?: {
      content?: string;
      tool_calls?: { function?: { name?: string; arguments?: unknown } }[];
    };
    done?: boolean;
  };
  try {
    parsed = JSON.parse(t);
  } catch {
    console.error("[local-model] stream: unparseable native NDJSON line");
    return false;
  }
  acc.validFrames += 1;
  const content = parsed.message?.content;
  if (typeof content === "string" && content.length > 0) {
    acc.content += content;
    onContentDelta?.(content);
  }
  if (Array.isArray(parsed.message?.tool_calls)) {
    for (const tc of parsed.message.tool_calls) {
      acc.nativeTools.push({ name: tc.function?.name ?? "", args: tc.function?.arguments });
    }
  }
  return parsed.done === true;
}

/**
 * Read a streamed response: a RAW-byte cap checked pre-decode (so a newline-less
 * flood can't grow the line buffer unbounded → OOM), ONE long-lived TextDecoder
 * (a multi-byte codepoint split across a chunk boundary must not decode to two
 * U+FFFDs), feeding each complete line to `onLine`. Stops on EOF or when
 * `onLine` reports done.
 */
async function readStream(
  res: Response,
  capBytes: number,
  onLine: (line: string) => boolean,
): Promise<void> {
  const body = res.body;
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let lineBuffer = "";
  let rawBytes = 0;
  let done = false;
  try {
    while (!done) {
      const { done: streamDone, value } = await reader.read().catch(readFailed);
      if (streamDone) break;
      if (!value) continue;
      rawBytes += value.byteLength;
      if (rawBytes > capBytes) {
        await reader.cancel().catch(() => {});
        throw tag(new Error(`local model response exceeded ${capBytes}-byte cap`), {
          kind: "too-large",
        });
      }
      lineBuffer += decoder.decode(value, { stream: true });
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        if (onLine(line)) {
          done = true;
          break;
        }
        nl = lineBuffer.indexOf("\n");
      }
    }
    // Flush any trailing partial codepoint, then a final unterminated line.
    if (!done) {
      lineBuffer += decoder.decode();
      if (lineBuffer.length > 0) onLine(lineBuffer);
    }
  } finally {
    reader.releaseLock();
  }
}

/** POST JSON and read a streamed response. Reuses `postLoopback`, whose timer is
 *  held across the whole read (cleared only after the stream fully drains), so a
 *  provider that sends headers then stalls is still killed. */
async function fetchStream(
  url: string,
  payload: unknown,
  opts: { timeoutMs: number; maxResponseBytes: number; signal?: AbortSignal; apiKey?: string },
  onLine: (line: string) => boolean,
): Promise<void> {
  return postLoopback(url, payload, opts, (res) => readStream(res, opts.maxResponseBytes, onLine));
}

/** Streamed variant of `chat()` — same return shape, content delivered live via
 *  `onContentDelta`. Tool calls are accumulated and dispatched only once the
 *  turn completes (never partially). */
async function chatStreaming(
  opts: ChatOpts,
  ctx: {
    base: string;
    transport: LocalModelTransport;
    temperature: number;
    toolChoice: ToolChoice;
    timeoutMs: number;
    maxResponseBytes: number;
    started: number;
  },
): Promise<ChatResult> {
  const { config, messages, tools, signal, onContentDelta } = opts;
  const { base, transport, temperature, toolChoice, timeoutMs, maxResponseBytes, started } = ctx;
  const acc = newStreamAccum();
  const url = transport === "v1" ? `${base}/v1/chat/completions` : `${base}/api/chat`;
  const body =
    transport === "v1"
      ? buildV1Body(config.modelId, messages, tools, temperature, toolChoice, true)
      : buildNativeBody(config.modelId, messages, tools, temperature, true);
  const onLine =
    transport === "v1"
      ? (line: string) => handleV1Line(line, acc, onContentDelta)
      : (line: string) => handleNativeLine(line, acc, onContentDelta);

  const { apiKey } = config;
  await fetchStream(url, body, { timeoutMs, maxResponseBytes, signal, apiKey }, onLine);

  // A 200 that produced zero recognizable frames (e.g. a reverse-proxy HTML
  // page despite stream:true) is a non-JSON response — body-free, like postJson.
  if (acc.validFrames === 0) {
    throw tag(new Error("local model returned a non-JSON response"), { kind: "unreadable" });
  }

  const toolCalls: RawToolCall[] =
    transport === "v1"
      ? [...acc.v1Tools.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, e]) => {
            // "" args (a no-param tool) parses like a missing field → {args:{}};
            // a malformed reassembled payload STILL yields {args:null,parseError}
            // so the loop's jsonParseFailures ledger stays honest (review C2).
            const { args, rawArgs, parseError } = parseArgs(e.args === "" ? null : e.args);
            return { id: e.id ?? nextId(), name: e.name ?? "", args, rawArgs, parseError };
          })
      : acc.nativeTools.map((tc) => {
          const { args, rawArgs, parseError } = parseArgs(tc.args);
          return { id: nextId(), name: tc.name, args, rawArgs, parseError };
        });

  return { content: acc.content, toolCalls, raw: null, latencyMs: Date.now() - started };
}

export async function chat(opts: ChatOpts): Promise<ChatResult> {
  const { config, messages, tools, temperature = 0.2, toolChoice = "auto", signal } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  // Validate-at-use: re-check the endpoint immediately before issuing the fetch,
  // so a config relocated server-side (M1a) can't drift past the loopback/LAN gate.
  const validated = validateEndpoint(config.endpoint);
  if (!validated.ok) throw new Error(`invalid local-model endpoint (${validated.code})`);

  const base = baseUrl(validated.url);
  const started = Date.now();
  const transport: LocalModelTransport = config.transport;

  // Streaming path (opt-in via onContentDelta). The non-streaming branches below
  // are unchanged — `stream:false` keeps their wire body byte-identical.
  if (opts.onContentDelta) {
    return chatStreaming(opts, {
      base,
      transport,
      temperature,
      toolChoice,
      timeoutMs,
      maxResponseBytes,
      started,
    });
  }

  if (transport === "v1") {
    const body = buildV1Body(config.modelId, messages, tools, temperature, toolChoice, false);
    const raw = (await postJson(`${base}/v1/chat/completions`, body, {
      timeoutMs,
      maxResponseBytes,
      signal,
      apiKey: config.apiKey,
    })) as {
      choices?: {
        message?: {
          content?: string;
          tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[];
        };
      }[];
    };
    const msg = raw.choices?.[0]?.message ?? {};
    const toolCalls: RawToolCall[] = (msg.tool_calls ?? []).map((tc) => {
      const { args, rawArgs, parseError } = parseArgs(tc.function?.arguments);
      return { id: tc.id ?? nextId(), name: tc.function?.name ?? "", args, rawArgs, parseError };
    });
    return { content: msg.content ?? "", toolCalls, raw, latencyMs: Date.now() - started };
  }

  // native /api/chat
  const body = buildNativeBody(config.modelId, messages, tools, temperature, false);
  const raw = (await postJson(`${base}/api/chat`, body, {
    timeoutMs,
    maxResponseBytes,
    signal,
    apiKey: config.apiKey,
  })) as {
    message?: {
      content?: string;
      tool_calls?: { function?: { name?: string; arguments?: unknown } }[];
    };
  };
  const msg = raw.message ?? {};
  const toolCalls: RawToolCall[] = (msg.tool_calls ?? []).map((tc) => {
    const { args, rawArgs, parseError } = parseArgs(tc.function?.arguments);
    return { id: nextId(), name: tc.function?.name ?? "", args, rawArgs, parseError };
  });
  return { content: msg.content ?? "", toolCalls, raw, latencyMs: Date.now() - started };
}
