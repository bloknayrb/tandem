/**
 * Shared wire contract for the server-relocated Models registry (#1123 M1a).
 *
 * Both the client (registry CRUD / one-time migration) and the server
 * (`src/server/models/`) import from here so the persisted shape, the API
 * path, and the provider enum live in one place. The server's Zod schema
 * (`src/server/models/schema.ts`) is the runtime source of truth; this module
 * holds the type witnesses + constants. A compile-time test
 * (`tests/shared/models-contract.test.ts`) asserts `z.infer<ModelsFileSchema>`
 * is assignable to `ModelsFile` here, mirroring the integrations-contract
 * precedent (`src/shared/integrations/contract.ts`).
 *
 * This is orthogonal to `IntegrationConfig`: the Models registry tracks AI
 * providers Tandem calls OUT to; `IntegrationConfig` tracks MCP clients that
 * connect IN. The two don't compete (see #659).
 */

// --- API path ----------------------------------------------------------------

/** Whole-file replace of the server-side models registry (#1123 M1a). */
export const API_MODELS = "/api/models";

/**
 * Whether local models may comment on and suggest changes to the document
 * (#1123, ADR-039's opt-in tier). Its own route and its own file
 * (`local-model-settings.json`), never a field of the registry: `POST
 * /api/models` replaces the whole registry from a client projection, so a
 * field there would be erased by any Models write.
 */
export const API_MODELS_LOCAL_SETTINGS = "/api/models/local-settings";

/** `GET /api/models/local-settings`. */
export interface LocalModelSettingsResponse {
  editing: boolean;
}

/**
 * `POST /api/models/local-settings` answer, on success (200) and on a failed
 * write (500) alike. `editing` is what the server is acting on now; `persisted`
 * says whether the disk agrees, i.e. whether it will still hold after a restart.
 */
export interface LocalModelSettingsPostResponse {
  editing: boolean;
  persisted: boolean;
  code?: string;
}

/**
 * Who answers chat: Claude, or the local model (#1123, ADR-039 amendment of
 * 2026-11-12). Its own route and its own file (`chat-answerer.json`). The
 * default is Claude, and saving or changing a model never changes it.
 */
export const API_MODELS_CHAT_ANSWERER = "/api/models/chat-answerer";

/** The switch's two positions. */
export type ChatAnswerer = "claude" | "local";

/**
 * Whether a local model can answer a chat now, and if not, why (#1123 part B,
 * Ruling B-2): the editor tells "nothing is saved or enabled" apart from "one
 * is saved but cannot be used", because their remedies differ. A closed enum:
 * it names no model, endpoint, id, path or count.
 *  - `usable`: a local model would answer;
 *  - `none`: no enabled local model is used (none saved, none enabled, or a
 *    default that is disabled or a cloud model);
 *  - the three unusable reasons of `resolveLocalModel`.
 */
export type LocalModelState =
  | "usable"
  | "none"
  | "no-default-chosen"
  | "endpoint-rejected"
  | "no-endpoint";

/** Every {@link LocalModelState}, for validating an answer. */
export const LOCAL_MODEL_STATES: readonly LocalModelState[] = [
  "usable",
  "none",
  "no-default-chosen",
  "endpoint-rejected",
  "no-endpoint",
];

/** `GET /api/models/chat-answerer`. `localModelResolves` and `localModelState`
 *  say only whether a local model would answer now and, if not, which closed
 *  reason — never which model, or where it points. */
export interface ChatAnswererResponse {
  answerer: ChatAnswerer;
  localModelResolves: boolean;
  /** Present on every 200 whatever the switch says; absent only when the check
   *  threw (then `localModelResolves` is false). #1123 part B, R1.3. */
  localModelState?: LocalModelState;
  /** This server process's run id, for judging a chat row's `localRun`
   *  (`shared/local-run.ts`). Authorises nothing. */
  runGeneration: string;
  /** #2461: when chat was set to the local model (epoch ms). Absent while it is
   *  not, and while Tandem does not know when it was. */
  localSince?: number;
}

/**
 * The notify-stream replay keys of the switch's notices (#1123). Defined here,
 * not in the server modules that raise them (`chat-answerer.ts`,
 * `local-model-announced.ts`, which re-export them), so the editor can key on
 * them too: a notice with one of these `dedupKey`s is a trigger to re-read the
 * switch (#1123 part B, R1.2). The keys only; the texts stay with the server.
 */
export const ANSWERER_LOCAL_NOTICE_KEY = "local-model-answerer-local";
export const ANSWERER_CLAUDE_NOTICE_KEY = "local-model-answerer-claude";
export const SETTINGS_CHANGED_NOTICE_KEY = "local-model-settings-changed";
export const CHAT_ANSWERER_NOTICE_KEYS: readonly string[] = [
  ANSWERER_LOCAL_NOTICE_KEY,
  ANSWERER_CLAUDE_NOTICE_KEY,
  SETTINGS_CHANGED_NOTICE_KEY,
];

/** `POST /api/models/chat-answerer` answer, on success (200) and on a failed
 *  write (500) alike: `answerer` is what the server is acting on now. */
export interface ChatAnswererPostResponse {
  answerer: ChatAnswerer;
  persisted: boolean;
  code?: string;
}

// --- Schema version ----------------------------------------------------------

/** On-disk `models.json` schema version. Net-new at M1a; no migrations yet. */
export const MODELS_SCHEMA_VERSION = 1 as const;

// --- Provider kinds ----------------------------------------------------------

/**
 * Provider tag for registry entries (#659). Source of truth — the client
 * (`useTandemSettings.ts`) re-exports these so every existing import path
 * still resolves.
 */
export type ModelProvider =
  | "anthropic"
  | "openai"
  | "gemini"
  | "local-ollama"
  | "local-llamacpp"
  | "local-lmstudio"
  | "local-other";

const ALL_PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "local-ollama",
  "local-llamacpp",
  // #1123 Decisions L1/L2 (2026-11-15): LM Studio, and any other local server
  // that offers the OpenAI-compatible chat API. Appended, never reordered: a
  // removed value would make this build's own `models.json` fail to parse.
  "local-lmstudio",
  "local-other",
] as const satisfies readonly ModelProvider[];

// Exhaustiveness: a member added to `ModelProvider` but not to the list above
// is a type error here, rather than a value every validator silently rejects.
type UnlistedProvider = Exclude<ModelProvider, (typeof ALL_PROVIDERS)[number]>;
const _everyProviderListed: [UnlistedProvider] extends [never] ? true : never = true;
void _everyProviderListed;

export const VALID_MODEL_PROVIDERS: readonly ModelProvider[] = ALL_PROVIDERS;

/**
 * Local providers drive an OpenAI-compatible loopback or private LAN endpoint and carry no
 * key material. The local-model collaborator loop (#1123, ADR-039) only
 * resolves a config when the default entry is one of these; a cloud default
 * leaves the loop inert (cloud BYO keys are v1.1).
 */
export const LOCAL_MODEL_PROVIDERS: readonly ModelProvider[] = [
  "local-ollama",
  "local-llamacpp",
  "local-lmstudio",
  "local-other",
];

export function isLocalProvider(provider: ModelProvider): boolean {
  return LOCAL_MODEL_PROVIDERS.includes(provider);
}

// --- Persisted shape ---------------------------------------------------------

/** Per-file cap so a corrupt or hand-edited registry can't run costs up. */
export const MODELS_ENTRY_MAX = 50;

/**
 * The persisted registry entry — the client `ModelRegistryEntry` minus the
 * transient `_legacyApiKey` (plaintext, never persisted) and any plaintext
 * `apiKey` (saved by the server in `model-keys.json`; only the opaque
 * `apiKeyRef` crosses the wire). The server schema is `.strict()`, so a stray
 * plaintext key on a request body is rejected, never silently stored.
 */
export interface ModelsEntry {
  /** Stable identifier (client `crypto.randomUUID()`). */
  id: string;
  provider: ModelProvider;
  displayName: string;
  modelId: string;
  /** Opaque reference to a saved API key (base64url, ≤64). */
  apiKeyRef?: string;
  /** Loopback or private LAN endpoint URL. Local providers only. Validated at resolve time. */
  endpoint?: string;
  enabled: boolean;
  params?: Record<string, number | string | boolean>;
}

export interface ModelsFile {
  schemaVersion: typeof MODELS_SCHEMA_VERSION;
  models: ModelsEntry[];
  /** Id of the default entry, or null. */
  defaultModelId: string | null;
}

// --- HTTP envelopes (#1123 M2) -----------------------------------------------

/**
 * `GET /api/models` response. `etag` is a content hash of the current registry
 * (see `getModelsEtag`); the client echoes it as `ifMatch` on the next write so
 * a stale write is rejected (409) rather than clobbering. For a non-loopback
 * (LAN) caller, `file`'s entries are allowlist-scrubbed — `endpoint`/`apiKeyRef`
 * (and any non-safe field) are omitted — so `file` is still a structurally
 * valid `ModelsFile` (those fields are optional), just less disclosed.
 */
export interface ModelsGetResponse {
  file: ModelsFile;
  etag: string;
}

/**
 * `POST /api/models` request body (#1123 M2). `ifMatch` is the ETag the client
 * last saw from `GET`; the server rejects the write (409) if it no longer
 * matches, so a stale writer reconciles instead of clobbering. `ifMatch` is a
 * sibling of `file` on the envelope — never a field on the persisted
 * `.strict()` `ModelsFile`.
 */
export interface ModelsPostBody {
  file: ModelsFile;
  ifMatch: string;
  /**
   * Set by the one-time localStorage→server reconcile, and by nothing else. It
   * only tells the server not to raise the "a different model now answers"
   * info notice for this write (#2404); it grants nothing, and a write that is
   * not from Tandem's own window is announced whatever it says.
   */
  reconcile?: boolean;
  /**
   * The id of a default that the client's automatic-default rule
   * (`autoDefaultFor` in `./auto-default.ts`) set in this write — sent by the
   * Models store when its automatic-default rule marked the default. It only
   * narrows what the server counts as the user's choice of a model: an
   * honoured marker means "marking this entry the default" is not, by itself,
   * read as the user choosing it (#1123, #2410). It grants nothing. The server
   * honours it only on a write from Tandem's own window, and only when it is
   * exactly what the rule would have produced from the written file;
   * otherwise it is ignored and the write is judged as if it were absent. It
   * is compared, never stored, logged or echoed.
   */
  autoDefaultId?: string;
}

/** `POST /api/models` success response — the new ETag after the write. */
export interface ModelsPostResponse {
  etag: string;
}

// --- HTTP error codes --------------------------------------------------------

/**
 * Returned (403) by `POST /api/models` and `POST /api/models/local-settings`
 * when the request does not come from Tandem's own window (#2404): the
 * browser-set `Origin` is not exactly one of Tandem's own page origins.
 */
export const ERROR_CODE_OWN_WINDOW_ONLY = "OWN_WINDOW_ONLY";
/** The plain reason that goes with {@link ERROR_CODE_OWN_WINDOW_ONLY}. */
export const OWN_WINDOW_ONLY_MESSAGE =
  "Local-model settings can only be changed in Tandem's own window.";
/** The environment variable that names the one extra origin a development or
 *  test setup may change these settings from. Read by the server at start. */
export const MODELS_DEV_ORIGIN_ENV = "TANDEM_MODELS_DEV_ORIGIN";

const LOOPBACK_DEV_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;
/**
 * Is `origin` a loopback page origin the server accepts as the value of
 * {@link MODELS_DEV_ORIGIN_ENV}: `http://127.0.0.1:<port>`, an explicit port
 * from 1 to 65535 other than 80 (a browser never writes port 80)? ONE
 * definition, shared: the server validates the variable with it and the
 * client uses it to decide whether to suggest the variable at all, so the
 * client can never suggest a value the server would refuse.
 */
export function isLoopbackDevOrigin(origin: string): boolean {
  const match = LOOPBACK_DEV_ORIGIN.exec(origin);
  if (!match) return false;
  const port = Number(match[1]);
  return port <= 65535 && port !== 80;
}

/** Returned when a POST /api/models body fails Zod validation. */
export const ERROR_CODE_INVALID_MODELS_FILE = "INVALID_MODELS_FILE";
/** Returned when persisting the models registry to disk fails. */
export const ERROR_CODE_MODELS_WRITE_FAILED = "MODELS_WRITE_FAILED";
/** 409 — the client's `ifMatch` ETag is stale; re-GET and reconcile. */
export const ERROR_CODE_MODELS_STALE = "MODELS_STALE";
/** 429 — a concurrent write is in flight; retry. */
export const ERROR_CODE_MODELS_BUSY = "MODELS_BUSY";
/** 400 — a POST /api/models/local-settings body was not `{ editing: boolean }`. */
export const ERROR_CODE_INVALID_LOCAL_MODEL_SETTINGS = "INVALID_LOCAL_MODEL_SETTINGS";
/** 500 — the setting could not be saved; the answer still carries the effective value. */
export const ERROR_CODE_LOCAL_MODEL_SETTINGS_WRITE_FAILED = "LOCAL_MODEL_SETTINGS_WRITE_FAILED";
/** `POST /api/models/chat-answerer` body was not `{ answerer: "claude" | "local" }`. */
export const ERROR_CODE_INVALID_CHAT_ANSWERER = "INVALID_CHAT_ANSWERER";
/**
 * `POST /api/models/chat-answerer`: the response said `persisted: false`. Either
 * the switch did not reach the disk (it may still have taken effect for this
 * run — the answer carries what is in effect), or the record that keeps the
 * next start quiet did not reach the disk (#1123 A2: a refused switch to the
 * local model, or a switch to Claude whose clear of a left-over "chosen" failed).
 */
export const ERROR_CODE_CHAT_ANSWERER_WRITE_FAILED = "CHAT_ANSWERER_WRITE_FAILED";
/** `POST /api/models/chat-answerer`: a later request won before this one
 *  settled (409). Nothing failed; the body carries the state now. */
export const ERROR_CODE_CHAT_ANSWERER_SUPERSEDED = "CHAT_ANSWERER_SUPERSEDED";
