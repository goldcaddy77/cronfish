// Model resolution + provider dispatch for cronfish MD jobs.
//
// Anthropic models run via the `claude` CLI in headless mode against
// api.anthropic.com.
//
// Local models also run via the `claude` CLI, but with ANTHROPIC_BASE_URL
// pointed at a local Anthropic-compatible endpoint (Ollama 0.14+ speaks
// Messages natively; LiteLLM proxies it for everything else). The model
// ID after the `local:` prefix is passed verbatim to `--model` and as
// the three slot overrides so sub-agents route locally too.
//
// `subconscious/<id>` models route the same way to api.subconscious.dev
// (a hosted Anthropic-compatible endpoint), through Broker on the host
// process's BROKER_URL and BROKER_TOKEN (POS-2311); see subconsciousClaudeEnv.

export type Provider = "anthropic" | "local" | "subconscious";

export interface Resolved {
  provider: Provider;
  id: string;
}

const ALIASES: Record<string, string> = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-4-6",
  opus: "claude-opus-4-7",
};

export function resolveModel(input: string | undefined): Resolved {
  const raw = (input ?? "haiku").trim();
  if (raw.startsWith("local:")) {
    return { provider: "local", id: raw.slice("local:".length) };
  }
  if (raw.startsWith("subconscious/")) {
    // Subconscious's model namespace includes the prefix (e.g.
    // subconscious/glm-5.2) — pass the id through verbatim.
    return { provider: "subconscious", id: raw };
  }
  if (ALIASES[raw]) return { provider: "anthropic", id: ALIASES[raw] };
  return { provider: "anthropic", id: raw };
}

// Env block to inject when spawning `claude` for a local model.
// Overridable via CRONFISH_LOCAL_BASE_URL / CRONFISH_LOCAL_AUTH_TOKEN
// so the same binary can target Ollama, LiteLLM, LM Studio, or a remote
// box on the LAN without touching cronfish.
export function localClaudeEnv(modelId: string): Record<string, string> {
  const baseUrl =
    process.env.CRONFISH_LOCAL_BASE_URL ?? "http://localhost:11434";
  const authToken = process.env.CRONFISH_LOCAL_AUTH_TOKEN ?? "ollama";
  return backendClaudeEnv(baseUrl, authToken, modelId);
}

// What the runner injects when it spawns `claude` for a non-Anthropic model,
// plus a line for the run log saying which way the call went.
export interface ClaudeSpawnEnv {
  env: Record<string, string>;
  // Inherited variables the child must NOT see. The runner spreads the host
  // env into the child, so a key the block does not set would otherwise
  // ride along (a host ANTHROPIC_API_KEY sent as x-api-key to Broker or to
  // a third-party endpoint; the Subconscious key beside a Broker call).
  unset: string[];
  trace?: string;
}

// Every backend block hides the retired Anthropic key from the child.
const ALWAYS_UNSET = ["ANTHROPIC_API_KEY"];
// On the Broker path the child holds no Subconscious credential at all.
const BROKER_UNSET = [...ALWAYS_UNSET, "SUBCONSCIOUS_API_KEY", "SUBCONSCIOUS_BASE_URL"];

// The child's env: the host env, minus what the block hides, plus the block.
export function mergeChildEnv(
  host: Record<string, string | undefined>,
  spawn: ClaudeSpawnEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(host)) if (v !== undefined) out[k] = v;
  for (const k of spawn.unset) delete out[k];
  return { ...out, ...spawn.env };
}

// The Broker client (`@goldcaddy77/broker`), as cronfish uses it. It is an
// optional peer dependency resolved from the HOST process (inside the agents
// repo, its vendored workspace copy), so the call rides the host's
// BROKER_URL and BROKER_TOKEN, i.e. the host's own Broker caller. cronfish
// never holds a token of its own.
export type BrokerClient = (
  slug: string,
  attribution: { purpose: string; label?: string },
) => { baseURL: string; apiKey: string; headers: Record<string, string> };

const BROKER_PACKAGE = "@goldcaddy77/broker";

async function importBrokerClient(): Promise<BrokerClient> {
  let mod: { broker?: BrokerClient };
  try {
    mod = await import(BROKER_PACKAGE);
  } catch {
    throw new Error(
      `[models] subconscious/* models go through Broker, but ${BROKER_PACKAGE} is not installed in the host. ` +
        `Install it beside cronfish (docs: broker repo docs/client.md), or set CRONFISH_BROKER_DIRECT=subconscious to call the vendor on SUBCONSCIOUS_API_KEY.`,
    );
  }
  if (typeof mod.broker !== "function") {
    throw new Error(`[models] ${BROKER_PACKAGE} has no broker() export`);
  }
  return mod.broker;
}

// Null when Broker answered at all (any HTTP status: it is up), else why not.
// Only a dead Broker opens the keyed backup; a refusal is Broker's to make.
async function probeBroker(root: string): Promise<string | null> {
  try {
    await fetch(`${root}/health`, { signal: AbortSignal.timeout(3000) });
    return null;
  } catch (e) {
    return (e as Error).message || String(e);
  }
}

let loadBroker: () => Promise<BrokerClient> = importBrokerClient;
let probe: (root: string) => Promise<string | null> = probeBroker;

// Test seam: swap the client loader and the reachability probe.
export function _setBrokerSeams(seams: {
  load?: () => Promise<BrokerClient>;
  probe?: (root: string) => Promise<string | null>;
}): void {
  loadBroker = seams.load ?? importBrokerClient;
  probe = seams.probe ?? probeBroker;
}

// CRONFISH_BROKER_DIRECT=subconscious (or `all`): the explicit override that
// sends the vendor the old way, on SUBCONSCIOUS_API_KEY.
function directOverride(): boolean {
  const raw = process.env.CRONFISH_BROKER_DIRECT ?? "";
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .some((s) => s === "subconscious" || s === "all");
}

function directSubconsciousEnv(modelId: string, why: string): ClaudeSpawnEnv {
  const baseUrl = (
    process.env.SUBCONSCIOUS_BASE_URL ?? "https://api.subconscious.dev"
  ).replace(/\/$/, "");
  const authToken = process.env.SUBCONSCIOUS_API_KEY;
  if (!authToken) {
    throw new Error(
      `[models] ${why}, and SUBCONSCIOUS_API_KEY is not set for the direct backup`,
    );
  }
  const trace = `WARN subconscious DIRECT on SUBCONSCIOUS_API_KEY, not Broker (${why}) base_url=${baseUrl}`;
  console.warn(`[models] ${trace}`);
  return { env: backendClaudeEnv(baseUrl, authToken, modelId), unset: ALWAYS_UNSET, trace };
}

// Broker attribution values must match this or Broker drops them.
const ATTRIBUTION_VALUE = /^[\w.:/@-]{1,120}$/;

// Env block for a `subconscious/*` model. api.subconscious.dev speaks the
// Anthropic Messages API, reached through Broker (`broker('subconscious')`):
// the base URL is <BROKER_URL>/v/subconscious and the caller's Broker token
// rides as the bearer. Broker holds the Subconscious key (POS-2311).
//
// The keyed backup (SUBCONSCIOUS_API_KEY, direct to the vendor) is used only
// when Broker does not answer at all, or under CRONFISH_BROKER_DIRECT; the
// returned trace says so in the run log. Missing Broker config is an error,
// never a silent fallback.
export async function subconsciousClaudeEnv(
  modelId: string,
  opts: { label?: string } = {},
): Promise<ClaudeSpawnEnv> {
  if (directOverride()) {
    return directSubconsciousEnv(modelId, "CRONFISH_BROKER_DIRECT override");
  }
  const client = await loadBroker();
  const label = opts.label && ATTRIBUTION_VALUE.test(opts.label) ? opts.label : undefined;
  let vendor: ReturnType<BrokerClient>;
  try {
    vendor = client("subconscious", { purpose: "cronfish", ...(label ? { label } : {}) });
  } catch (e) {
    // A label Broker would drop (it looks random) is not worth failing the run.
    if (!label || !/attribution/.test((e as Error).message)) throw e;
    vendor = client("subconscious", { purpose: "cronfish" });
  }
  // Broker's own root: BROKER_URL as the client normalized it, path kept.
  const root = vendor.baseURL.replace(/\/v\/subconscious$/, "");
  const down = await probe(root);
  if (down !== null) {
    return directSubconsciousEnv(modelId, `Broker unreachable at ${root}: ${down}`);
  }
  const env = backendClaudeEnv(vendor.baseURL, vendor.apiKey, modelId);
  const headers = Object.entries(vendor.headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  if (headers) env.ANTHROPIC_CUSTOM_HEADERS = headers;
  return {
    env,
    unset: BROKER_UNSET,
    trace: `subconscious via Broker base_url=${vendor.baseURL}`,
  };
}

// Env block for spawning `claude` against the given provider, or undefined
// for api.anthropic.com models. Single dispatch point for the runner.
export async function claudeEnvFor(
  r: Resolved,
  opts: { label?: string } = {},
): Promise<ClaudeSpawnEnv | undefined> {
  if (r.provider === "local") return { env: localClaudeEnv(r.id), unset: ALWAYS_UNSET };
  if (r.provider === "subconscious") return subconsciousClaudeEnv(r.id, opts);
  return undefined;
}

function backendClaudeEnv(
  baseUrl: string,
  authToken: string,
  modelId: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    // Bearer only. ANTHROPIC_API_KEY is retired: cronfish never sets or
    // reads it (POS-2311).
    ANTHROPIC_AUTH_TOKEN: authToken,
    ANTHROPIC_MODEL: modelId,
    ANTHROPIC_SMALL_FAST_MODEL: modelId,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
    ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
    ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
    CLAUDE_CODE_SUBAGENT_MODEL: modelId,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}
