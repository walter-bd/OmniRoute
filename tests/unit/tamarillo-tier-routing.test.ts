/**
 * Tamarillo tier routing (open-sse/services/autoCombo/tamarilloTier.ts) and its wiring in
 * resolveAutoStrategyOrder. The classifier service is a real loopback HTTP server, so the
 * default transport and the outbound guard are exercised too: no fetch mocking.
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  TAMARILLO_FAILURE_COOLDOWN_MS,
  TAMARILLO_MAX_TEXT_CHARS,
  applyRuleFloor,
  createTierClassifier,
  createTierResolver,
  extractClassifierText,
  firstTierSubset,
  orderByTier,
  resolveTierRoutingConfig,
  tierPreference,
  type TamarilloTransport,
  type Tier,
  type TierRoutingConfig,
} from "@omniroute/open-sse/services/autoCombo/tamarilloTier.ts";
import { resolveAutoStrategyOrder } from "@omniroute/open-sse/services/combo/resolveAutoStrategy.ts";
import { parseAutoConfig } from "@omniroute/open-sse/services/combo/autoConfig.ts";
import { comboRuntimeConfigSchema } from "@/shared/validation/schemas/combo.ts";
import {
  TIER_ROUTER_STRATEGY_OPTIONS,
  assignModelTier,
  buildTierRoutingPatch,
  getModelTier,
} from "@/lib/combos/intelligentRouting.ts";
import { resetDbInstance } from "@/lib/db/core.ts";

after(() => {
  resetDbInstance();
});

const enabledConfig = (over: Partial<TierRoutingConfig> = {}): TierRoutingConfig => ({
  timeoutMs: 500,
  ruleFloor: false,
  tiers: { weak: [], medium: [], strong: [] },
  ...over,
});

// ── config ───────────────────────────────────────────────────────────────────

test("resolveTierRoutingConfig: only an enabled object resolves", () => {
  assert.equal(resolveTierRoutingConfig(undefined), undefined);
  assert.equal(resolveTierRoutingConfig([]), undefined);
  assert.equal(resolveTierRoutingConfig({ enabled: false }), undefined);
  assert.equal(resolveTierRoutingConfig({ baseUrl: "http://x" }), undefined);
  assert.equal(resolveTierRoutingConfig({ enabled: true })?.timeoutMs, 500);
});

test("resolveTierRoutingConfig: timeout is clamped, bad thresholds are dropped", () => {
  assert.equal(resolveTierRoutingConfig({ enabled: true, timeoutMs: 5 })?.timeoutMs, 20);
  assert.equal(resolveTierRoutingConfig({ enabled: true, timeoutMs: 99999 })?.timeoutMs, 2000);

  const ok = resolveTierRoutingConfig({
    enabled: true,
    mediumThreshold: 0.4,
    strongThreshold: 0.9,
  });
  assert.deepEqual([ok?.mediumThreshold, ok?.strongThreshold], [0.4, 0.9]);

  const inverted = resolveTierRoutingConfig({
    enabled: true,
    mediumThreshold: 0.9,
    strongThreshold: 0.4,
  });
  assert.deepEqual([inverted?.mediumThreshold, inverted?.strongThreshold], [undefined, undefined]);
  assert.equal(
    resolveTierRoutingConfig({ enabled: true, mediumThreshold: 1.5 })?.mediumThreshold,
    undefined
  );
});

test("resolveTierRoutingConfig: tier lists keep only non-empty strings", () => {
  const cfg = resolveTierRoutingConfig({
    enabled: true,
    tiers: { weak: [" a ", "", 3, "b"], strong: "nope" },
  });
  assert.deepEqual(cfg?.tiers, { weak: ["a", "b"], medium: [], strong: [] });
});

// ── text extraction ──────────────────────────────────────────────────────────

test("extractClassifierText: last user turn with text; tool-result-only turns are skipped", () => {
  const messages = [
    { role: "user", content: "refactor the parser" },
    { role: "assistant", content: [{ type: "tool_use", id: "1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "file body" }] },
  ];
  assert.equal(extractClassifierText(messages), "refactor the parser");
});

test("extractClassifierText: joins text parts, ignores the OpenAI tool role, caps length", () => {
  assert.equal(
    extractClassifierText([
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "image_url" },
          { type: "input_text", text: "b" },
        ],
      },
      { role: "tool", content: "ignored" },
    ]),
    "a\nb"
  );
  assert.equal(extractClassifierText([{ role: "assistant", content: "x" }]), null);
  assert.equal(extractClassifierText("nope"), null);
  assert.equal(
    extractClassifierText([{ role: "user", content: "z".repeat(TAMARILLO_MAX_TEXT_CHARS + 500) }])
      ?.length,
    TAMARILLO_MAX_TEXT_CHARS
  );
});

// ── tier ordering ────────────────────────────────────────────────────────────

test("tierPreference: chosen, then stronger (nearest first), then weaker (nearest first)", () => {
  assert.deepEqual(tierPreference("weak"), ["weak", "medium", "strong"]);
  assert.deepEqual(tierPreference("medium"), ["medium", "strong", "weak"]);
  assert.deepEqual(tierPreference("strong"), ["strong", "medium", "weak"]);
});

test("orderByTier is stable inside a tier and puts tierless models last", () => {
  const items = [
    { id: "w1", t: "weak" as Tier },
    { id: "none", t: null },
    { id: "s1", t: "strong" as Tier },
    { id: "m1", t: "medium" as Tier },
    { id: "s2", t: "strong" as Tier },
  ];
  const ids = (chosen: Tier) => orderByTier(items, (i) => i.t, chosen).map((i) => i.id);
  assert.deepEqual(ids("strong"), ["s1", "s2", "m1", "w1", "none"]);
  assert.deepEqual(ids("weak"), ["w1", "m1", "s1", "s2", "none"]);
  assert.deepEqual(ids("medium"), ["m1", "s1", "s2", "w1", "none"]);
});

test("firstTierSubset skips empty tiers and leaves a tierless pool untouched", () => {
  const tierOf = (m: string): Tier | null => (m === "w" ? "weak" : m === "s" ? "strong" : null);
  assert.deepEqual(firstTierSubset(["w", "s"], tierOf, "medium"), { items: ["s"], tier: "strong" });
  assert.deepEqual(firstTierSubset(["w"], tierOf, "strong"), { items: ["w"], tier: "weak" });
  const tierless = ["x", "y"];
  assert.deepEqual(firstTierSubset(tierless, tierOf, "weak"), { items: tierless, tier: null });
});

test("applyRuleFloor only raises the tier", () => {
  assert.equal(applyRuleFloor("weak", "cheap"), "medium");
  assert.equal(applyRuleFloor("weak", "premium"), "strong");
  assert.equal(applyRuleFloor("strong", "cheap"), "strong");
  assert.equal(applyRuleFloor("medium", undefined), "medium");
  assert.equal(applyRuleFloor("weak", "free"), "weak");
});

test("createTierResolver: explicit lists win, unlisted models have no tier", () => {
  const resolve = createTierResolver(
    enabledConfig({ tiers: { weak: ["openai/mini"], medium: [], strong: ["anthropic/opus"] } })
  );
  assert.equal(resolve({ provider: "openai", modelStr: "openai/mini" }), "weak");
  assert.equal(resolve({ provider: "openai", modelStr: "mini" }), "weak");
  assert.equal(resolve({ provider: "anthropic", modelStr: "anthropic/opus" }), "strong");
  assert.equal(resolve({ provider: "google", modelStr: "google/flash" }), null);
});

test("createTierResolver: with no lists, tiers come from the price class", () => {
  const resolve = createTierResolver(enabledConfig());
  const tier = resolve({ provider: "anthropic", modelStr: "anthropic/claude-opus-4-1" });
  assert.ok(tier === "weak" || tier === "medium" || tier === "strong");
});

// ── classifier client ────────────────────────────────────────────────────────

const okTransport =
  (
    tier: string,
    calls: Array<{ url: string; body: Record<string, unknown> }> = []
  ): TamarilloTransport =>
  async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ tier, p_strong: 0.61 }), { status: 200 });
  };

test("classify: posts the text and thresholds, returns the tier", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const classifier = createTierClassifier({ transport: okTransport("medium", calls) });
  const result = await classifier.classify(
    [{ role: "user", content: "why is the build red?" }],
    enabledConfig({ baseUrl: "http://10.0.0.5:20190/", mediumThreshold: 0.3, strongThreshold: 0.7 })
  );
  assert.equal(result.ok === true && result.tier, "medium");
  assert.equal(calls[0].url, "http://10.0.0.5:20190/v1/classify");
  assert.deepEqual(calls[0].body, {
    text: "why is the build red?",
    medium_threshold: 0.3,
    strong_threshold: 0.7,
  });
});

test("classify: omitted thresholds are not sent", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const classifier = createTierClassifier({ transport: okTransport("weak", calls) });
  await classifier.classify(
    [{ role: "user", content: "hi" }],
    enabledConfig({ baseUrl: "http://h:1" })
  );
  assert.deepEqual(Object.keys(calls[0].body), ["text"]);
});

test("classify: no user text means no call", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const classifier = createTierClassifier({ transport: okTransport("weak", calls) });
  const result = await classifier.classify([{ role: "assistant", content: "x" }], enabledConfig());
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
});

test("classify: failures fail open, then cool down per base URL", async () => {
  let now = 1_000;
  let calls = 0;
  const transport: TamarilloTransport = async () => {
    calls += 1;
    return new Response("boom", { status: 503 });
  };
  const classifier = createTierClassifier({ transport, now: () => now });
  const cfg = enabledConfig({ baseUrl: "http://a:1" });
  const messages = [{ role: "user", content: "hello" }];

  const warn = console.warn;
  console.warn = () => {};
  try {
    const first = await classifier.classify(messages, cfg);
    assert.deepEqual(first, { ok: false, reason: "call failed: HTTP 503" });
    const second = await classifier.classify(messages, cfg);
    assert.equal(second.ok === false && second.reason, "cooling down after a failed call");
    assert.equal(calls, 1);

    // A different origin has its own cooldown.
    await classifier.classify(messages, enabledConfig({ baseUrl: "http://b:1" }));
    assert.equal(calls, 2);

    now += TAMARILLO_FAILURE_COOLDOWN_MS + 1;
    await classifier.classify(messages, cfg);
    assert.equal(calls, 3);
  } finally {
    console.warn = warn;
  }
});

test("classify: malformed answers and unknown tiers fail open", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const body of [{ tier: "huge" }, { nothing: true }, null]) {
      const classifier = createTierClassifier({
        transport: async () => new Response(JSON.stringify(body), { status: 200 }),
      });
      const result = await classifier.classify(
        [{ role: "user", content: "x" }],
        enabledConfig({ baseUrl: "http://m:1" })
      );
      assert.equal(result.ok, false);
    }
  } finally {
    console.warn = warn;
  }
});

// ── schema + UI helpers ──────────────────────────────────────────────────────

test("schema: tier routing validates and conflicts with nadir/decision", () => {
  const parse = (config: unknown) => comboRuntimeConfigSchema.safeParse(config);
  assert.equal(parse({ tierRouting: { enabled: true, tiers: { weak: ["a/b"] } } }).success, true);
  assert.equal(parse({ tierRouting: { enabled: true, timeoutMs: 5 } }).success, false);
  assert.equal(parse({ tierRouting: { enabled: true, surprise: 1 } }).success, false);
  assert.equal(
    parse({ tierRouting: { enabled: true, mediumThreshold: 0.9, strongThreshold: 0.2 } }).success,
    false
  );
  assert.equal(parse({ routerStrategy: "nadir", tierRouting: { enabled: true } }).success, false);
  assert.equal(
    parse({ auto: { routerStrategy: "decision", tierRouting: { enabled: true } } }).success,
    false
  );
  assert.equal(parse({ routerStrategy: "nadir", tierRouting: { enabled: false } }).success, true);
  assert.equal(parse({ routerStrategy: "cost", tierRouting: { enabled: true } }).success, true);
});

test("UI helpers: six strategies, model assignment moves between tiers, enabling resets nadir", () => {
  assert.deepEqual(
    TIER_ROUTER_STRATEGY_OPTIONS.map((o) => o.id),
    ["rules", "score", "cost", "latency", "sla-aware", "lkgp"]
  );

  let block: unknown = { enabled: true };
  const tiers1 = assignModelTier(block, "a/x", "weak");
  block = { enabled: true, tiers: tiers1 };
  assert.equal(getModelTier(block, "a/x"), "weak");
  const tiers2 = assignModelTier(block, "a/x", "strong");
  assert.deepEqual(tiers2, { weak: [], medium: [], strong: ["a/x"] });
  assert.deepEqual(assignModelTier({ tiers: tiers2 }, "a/x", ""), {
    weak: [],
    medium: [],
    strong: [],
  });

  assert.deepEqual(buildTierRoutingPatch({ routerStrategy: "nadir" }, { enabled: true }), {
    tierRouting: { enabled: true },
    routerStrategy: "rules",
  });
  assert.deepEqual(buildTierRoutingPatch({ routerStrategy: "cost" }, { enabled: true }), {
    tierRouting: { enabled: true },
  });
  assert.deepEqual(
    buildTierRoutingPatch({ tierRouting: { enabled: true, baseUrl: "http://x" } }, { baseUrl: "" }),
    { tierRouting: { enabled: true } }
  );
});

test("parseAutoConfig reads tierRouting from config.auto", () => {
  const parsed = parseAutoConfig(
    {
      id: "c",
      name: "c",
      config: { auto: { tierRouting: { enabled: true, ruleFloor: true } } },
    } as never,
    []
  );
  assert.equal(parsed.tierRoutingConfig?.ruleFloor, true);
  assert.equal(
    parseAutoConfig({ id: "c", name: "c", config: {} } as never, []).tierRoutingConfig,
    undefined
  );
});

// ── resolveAutoStrategyOrder end to end ──────────────────────────────────────

const noopLog = { info() {}, warn() {}, error() {}, debug() {} } as never;

// weak: mini ($0.5) · medium: mid ($3) · strong: big ($10), opus ($25)
const MODELS = [
  { provider: "openai", model: "mini", cost: 0.5 },
  { provider: "google", model: "mid", cost: 3 },
  { provider: "openai", model: "big", cost: 10 },
  { provider: "anthropic", model: "opus", cost: 25 },
];
const TIERS_LISTS = { weak: ["mini"], medium: ["mid"], strong: ["big", "opus"] };

const targets = () =>
  MODELS.map(({ provider, model }) => ({
    kind: "model",
    stepId: `s-${model}`,
    executionKey: `${provider}>${model}`,
    modelStr: model,
    provider,
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  }));

const candidates = () =>
  MODELS.map(({ provider, model, cost }) => ({
    kind: "model",
    stepId: `s-${model}`,
    executionKey: `${provider}>${model}`,
    modelStr: model,
    provider,
    model,
    connectionId: null,
    quotaRemaining: 100,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED",
    costPer1MTokens: cost,
    p95LatencyMs: 100,
    latencyStdDev: 10,
    errorRate: 0,
  }));

async function resolveOrder(
  auto: Record<string, unknown>,
  messages: unknown[] = [{ role: "user", content: "fix the flaky payment webhook" }]
) {
  const result = (await resolveAutoStrategyOrder({
    orderedTargets: targets(),
    body: { messages },
    combo: { id: "c1", name: "tiered", config: { auto: { explorationRate: 0, ...auto } } },
    settings: null,
    config: {},
    relayOptions: null,
    resilienceSettings: { quotaPreflight: { enabled: false } },
    log: noopLog,
    buildAutoCandidates: (async () => candidates()) as never,
  } as never)) as { orderedTargets: Array<{ modelStr: string }> };
  return result.orderedTargets.map((t) => t.modelStr);
}

let server: http.Server;
let baseUrl: string;
let requestBodies: Array<Record<string, unknown>> = [];
let nextTier = "strong";

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requestBodies.push(JSON.parse(raw));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ tier: nextTier, p_strong: 0.77 }));
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.TAMARILLO_TIER_ROUTING_ENABLED = "true";
});

after(async () => {
  delete process.env.TAMARILLO_TIER_ROUTING_ENABLED;
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
});

const tierAuto = (over: Record<string, unknown> = {}) => ({
  tierRouting: { enabled: true, baseUrl, tiers: TIERS_LISTS },
  ...over,
});

test("strong: the cost strategy picks the cheapest model INSIDE the strong tier", async () => {
  nextTier = "strong";
  requestBodies = [];
  const order = await resolveOrder(tierAuto({ routerStrategy: "cost" }));
  // Cost alone would pick "mini" ($0.5); tier routing restricts it to strong: big ($10) < opus ($25).
  assert.deepEqual(order.slice(0, 2), ["big", "opus"]);
  assert.deepEqual(order.slice(2), ["mid", "mini"]);
  assert.equal(requestBodies.length, 1);
  assert.equal(requestBodies[0].text, "fix the flaky payment webhook");
});

test("weak: the chosen tier leads, then stronger tiers, then nothing weaker is left", async () => {
  nextTier = "weak";
  const order = await resolveOrder(tierAuto({ routerStrategy: "cost" }));
  assert.deepEqual(order, ["mini", "mid", "big", "opus"]);
});

test("medium: falls back to stronger tiers before weaker ones", async () => {
  nextTier = "medium";
  const order = await resolveOrder(tierAuto({ routerStrategy: "cost" }));
  assert.deepEqual(order, ["mid", "big", "opus", "mini"]);
});

test("an empty chosen tier moves on to the next tier in preference order", async () => {
  nextTier = "medium";
  const order = await resolveOrder(
    tierAuto({
      routerStrategy: "cost",
      tierRouting: {
        enabled: true,
        baseUrl,
        tiers: { weak: ["mini"], medium: [], strong: ["big", "opus"] },
      },
    })
  );
  assert.deepEqual(order.slice(0, 2), ["big", "opus"]);
});

test("the rules strategy also routes inside the tier", async () => {
  nextTier = "weak";
  const order = await resolveOrder(tierAuto({ routerStrategy: "rules" }));
  assert.equal(order[0], "mini");
});

test("flag off: no call and the same order as a combo without tier routing", async () => {
  nextTier = "strong";
  requestBodies = [];
  const baseline = await resolveOrder({ routerStrategy: "cost" });
  process.env.TAMARILLO_TIER_ROUTING_ENABLED = "false";
  try {
    assert.deepEqual(await resolveOrder(tierAuto({ routerStrategy: "cost" })), baseline);
  } finally {
    process.env.TAMARILLO_TIER_ROUTING_ENABLED = "true";
  }
  assert.equal(requestBodies.length, 0);
  assert.equal(baseline[0], "mini");
});

test("an unreachable service fails open to today's routing", async () => {
  const baseline = await resolveOrder({ routerStrategy: "cost" });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const order = await resolveOrder(
      tierAuto({
        routerStrategy: "cost",
        tierRouting: { enabled: true, baseUrl: "http://127.0.0.1:1", tiers: TIERS_LISTS },
      })
    );
    assert.deepEqual(order, baseline);
  } finally {
    console.warn = warn;
  }
});

test("prompt-deciding strategies never combine with tier routing: no call is made", async () => {
  requestBodies = [];
  await resolveOrder(tierAuto({ routerStrategy: "decision" }));
  assert.equal(requestBodies.length, 0);
});

test("models listed in no tier are tried last", async () => {
  nextTier = "weak";
  const order = await resolveOrder(
    tierAuto({
      routerStrategy: "cost",
      tierRouting: {
        enabled: true,
        baseUrl,
        tiers: { weak: ["mini"], medium: [], strong: ["opus"] },
      },
    })
  );
  assert.deepEqual(order, ["mini", "opus", "mid", "big"]);
});

test("a tool-result-only last turn classifies the earlier human request", async () => {
  nextTier = "strong";
  requestBodies = [];
  await resolveOrder(tierAuto({ routerStrategy: "cost" }), [
    { role: "user", content: "migrate the billing tables" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  ]);
  assert.equal(requestBodies[0].text, "migrate the billing tables");
});
