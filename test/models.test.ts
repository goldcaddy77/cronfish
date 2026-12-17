import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  _setBrokerSeams,
  type BrokerClient,
  claudeEnvFor,
  localClaudeEnv,
  mergeChildEnv,
  resolveModel,
  subconsciousClaudeEnv,
} from "../src/models.ts";

const SAVED = {
  key: process.env.SUBCONSCIOUS_API_KEY,
  url: process.env.SUBCONSCIOUS_BASE_URL,
};

beforeEach(() => {
  delete process.env.SUBCONSCIOUS_API_KEY;
  delete process.env.SUBCONSCIOUS_BASE_URL;
});

afterEach(() => {
  if (SAVED.key === undefined) delete process.env.SUBCONSCIOUS_API_KEY;
  else process.env.SUBCONSCIOUS_API_KEY = SAVED.key;
  if (SAVED.url === undefined) delete process.env.SUBCONSCIOUS_BASE_URL;
  else process.env.SUBCONSCIOUS_BASE_URL = SAVED.url;
});

describe("resolveModel", () => {
  test("aliases resolve to anthropic ids", () => {
    expect(resolveModel("haiku")).toEqual({
      provider: "anthropic",
      id: "claude-haiku-4-5-20251001",
    });
  });

  test("raw ids pass through as anthropic", () => {
    expect(resolveModel("claude-sonnet-4-6")).toEqual({
      provider: "anthropic",
      id: "claude-sonnet-4-6",
    });
  });

  test("local: prefix strips to bare id", () => {
    expect(resolveModel("local:qwen3:30b")).toEqual({
      provider: "local",
      id: "qwen3:30b",
    });
  });

  test("subconscious/ prefix keeps the id verbatim", () => {
    expect(resolveModel("subconscious/glm-5.2")).toEqual({
      provider: "subconscious",
      id: "subconscious/glm-5.2",
    });
  });

  test("undefined defaults to haiku", () => {
    expect(resolveModel(undefined).provider).toBe("anthropic");
  });
});

const FAKE_TOKEN = "fake-agents-server-token";
const fakeBroker: BrokerClient = (slug, attribution) => {
  const headers: Record<string, string> = { "x-broker-purpose": attribution.purpose };
  if (attribution.label) headers["x-broker-label"] = attribution.label;
  const base = `http://127.0.0.1:8797/v/${slug}`;
  return { baseURL: base, apiKey: FAKE_TOKEN, headers };
};
const up = async () => null;
const down = async () => "connect ECONNREFUSED 127.0.0.1:8797";

describe("subconsciousClaudeEnv", () => {
  beforeEach(() => {
    delete process.env.CRONFISH_BROKER_DIRECT;
    _setBrokerSeams({ load: async () => fakeBroker, probe: up });
  });
  afterEach(() => {
    delete process.env.CRONFISH_BROKER_DIRECT;
    _setBrokerSeams({});
  });

  test("goes through Broker: base URL, caller token as bearer, attribution headers", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    const { env, trace } = await subconsciousClaudeEnv("subconscious/glm-5.3", {
      label: "cronfish:daily-brief",
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8797/v/subconscious");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(FAKE_TOKEN);
    expect(env.ANTHROPIC_MODEL).toBe("subconscious/glm-5.3");
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("subconscious/glm-5.3");
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe(
      "x-broker-purpose: cronfish\nx-broker-label: cronfish:daily-brief",
    );
    expect(trace).toContain("via Broker");
    // The vendor key is never handed to the child on the Broker path.
    expect(Object.values(env)).not.toContain("fake-subconscious-key");
  });

  test("never sets the retired ANTHROPIC_API_KEY", async () => {
    const { env } = await subconsciousClaudeEnv("subconscious/glm-5.3");
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect("ANTHROPIC_API_KEY" in localClaudeEnv("qwen3:30b")).toBe(false);
  });

  test("a label Broker would drop is left off, the call still goes", async () => {
    const { env } = await subconsciousClaudeEnv("subconscious/glm-5.3", {
      label: "has spaces",
    });
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("x-broker-purpose: cronfish");
  });

  test("missing Broker config fails closed, never falls back to the key", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    _setBrokerSeams({
      load: async () => () => {
        throw new Error("BROKER_TOKEN is not set");
      },
      probe: up,
    });
    await expect(subconsciousClaudeEnv("subconscious/glm-5.3")).rejects.toThrow(
      "BROKER_TOKEN",
    );
  });

  test("missing client package fails closed with the fix", async () => {
    _setBrokerSeams({
      load: async () => {
        throw new Error("@goldcaddy77/broker is not installed in the host");
      },
      probe: up,
    });
    await expect(subconsciousClaudeEnv("subconscious/glm-5.3")).rejects.toThrow(
      "@goldcaddy77/broker",
    );
  });

  test("the real loader names the package when the host lacks it", async () => {
    _setBrokerSeams({});
    // cronfish's own checkout does not install the optional peer.
    await expect(subconsciousClaudeEnv("subconscious/glm-5.3")).rejects.toThrow(
      "@goldcaddy77/broker is not installed",
    );
  });

  test("Broker unreachable: keyed backup with a trace", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    _setBrokerSeams({ load: async () => fakeBroker, probe: down });
    const { env, trace } = await subconsciousClaudeEnv("subconscious/glm-5.3");
    expect(env.ANTHROPIC_BASE_URL).toBe("https://api.subconscious.dev");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("fake-subconscious-key");
    expect(trace).toContain("DIRECT");
    expect(trace).toContain("Broker unreachable");
  });

  test("Broker unreachable and no key: a clear error", async () => {
    _setBrokerSeams({ load: async () => fakeBroker, probe: down });
    await expect(subconsciousClaudeEnv("subconscious/glm-5.3")).rejects.toThrow(
      "SUBCONSCIOUS_API_KEY",
    );
  });

  test("CRONFISH_BROKER_DIRECT override goes direct without touching Broker", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    process.env.CRONFISH_BROKER_DIRECT = "openrouter, subconscious";
    _setBrokerSeams({
      load: async () => {
        throw new Error("should not load the client");
      },
    });
    const { env, trace } = await subconsciousClaudeEnv("subconscious/glm-5.3");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("fake-subconscious-key");
    expect(trace).toContain("CRONFISH_BROKER_DIRECT");
  });

  test("SUBCONSCIOUS_BASE_URL override applies to the direct path, trailing slash stripped", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    process.env.SUBCONSCIOUS_BASE_URL = "https://proxy.example.com/";
    process.env.CRONFISH_BROKER_DIRECT = "all";
    const { env } = await subconsciousClaudeEnv("subconscious/glm-5.3");
    expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
  });
});

describe("mergeChildEnv: what the child claude actually gets", () => {
  afterEach(() => {
    delete process.env.CRONFISH_BROKER_DIRECT;
    _setBrokerSeams({});
  });
  const HOST = {
    PATH: "/usr/bin",
    ANTHROPIC_API_KEY: "fake-anthropic-key",
    SUBCONSCIOUS_API_KEY: "fake-subconscious-key",
    SUBCONSCIOUS_BASE_URL: "https://proxy.example.com",
    BROKER_TOKEN: FAKE_TOKEN,
  };

  test("Broker path: no host Anthropic or Subconscious credential reaches the child", async () => {
    _setBrokerSeams({ load: async () => fakeBroker, probe: up });
    const child = mergeChildEnv(HOST, await subconsciousClaudeEnv("subconscious/glm-5.3"));
    expect(child.ANTHROPIC_API_KEY).toBeUndefined();
    expect(child.SUBCONSCIOUS_API_KEY).toBeUndefined();
    expect(child.SUBCONSCIOUS_BASE_URL).toBeUndefined();
    expect(child.ANTHROPIC_AUTH_TOKEN).toBe(FAKE_TOKEN);
    expect(child.PATH).toBe("/usr/bin");
  });

  test("direct path: the host Anthropic key never goes to Subconscious", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    process.env.CRONFISH_BROKER_DIRECT = "subconscious";
    const child = mergeChildEnv(HOST, await subconsciousClaudeEnv("subconscious/glm-5.3"));
    expect(child.ANTHROPIC_API_KEY).toBeUndefined();
    expect(child.ANTHROPIC_AUTH_TOKEN).toBe("fake-subconscious-key");
  });

  test("local path: the host Anthropic key never goes to the local endpoint", async () => {
    const r = await claudeEnvFor(resolveModel("local:qwen3:30b"));
    expect(mergeChildEnv(HOST, r!).ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe("the Broker reachability probe", () => {
  afterEach(() => _setBrokerSeams({}));

  test("probes BROKER_URL's own root, path kept", async () => {
    const pathed: BrokerClient = (slug, a) => ({
      ...fakeBroker(slug, a),
      baseURL: `https://host.example/broker/v/${slug}`,
    });
    let probed = "";
    _setBrokerSeams({ load: async () => pathed, probe: async (root) => ((probed = root), null) });
    await subconsciousClaudeEnv("subconscious/glm-5.3");
    expect(probed).toBe("https://host.example/broker");
  });

  test("the real probe reads a refused connection as unreachable", async () => {
    process.env.SUBCONSCIOUS_API_KEY = "fake-subconscious-key";
    const dead: BrokerClient = (slug, a) => ({
      ...fakeBroker(slug, a),
      baseURL: `http://127.0.0.1:1/v/${slug}`,
    });
    _setBrokerSeams({ load: async () => dead }); // real probe
    const { trace } = await subconsciousClaudeEnv("subconscious/glm-5.3");
    expect(trace).toContain("Broker unreachable at http://127.0.0.1:1");
  });
});

describe("claudeEnvFor", () => {
  afterEach(() => _setBrokerSeams({}));

  test("anthropic → undefined (no env injection)", async () => {
    expect(await claudeEnvFor(resolveModel("sonnet"))).toBeUndefined();
  });

  test("local → localClaudeEnv block", async () => {
    const r = await claudeEnvFor(resolveModel("local:qwen3:30b"));
    expect(r?.env).toEqual(localClaudeEnv("qwen3:30b"));
    expect(r?.env.ANTHROPIC_BASE_URL).toBe("http://localhost:11434");
  });

  test("subconscious → the Broker block", async () => {
    _setBrokerSeams({ load: async () => fakeBroker, probe: up });
    const r = await claudeEnvFor(resolveModel("subconscious/glm-5.3"));
    expect(r?.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8797/v/subconscious");
    expect(r?.env.ANTHROPIC_MODEL).toBe("subconscious/glm-5.3");
  });
});
