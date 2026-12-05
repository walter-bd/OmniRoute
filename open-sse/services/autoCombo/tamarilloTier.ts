/**
 * tamarilloTier.ts — pick a model TIER (weak | medium | strong) for a request with a
 * local Tamarillo prompt-complexity service, so the combo's router strategy can then
 * choose the model and account inside that tier.
 *
 * Tamarillo only decides the tier. Which model and account serve it is still decided by
 * the Router Strategy of the Intelligent Auto step (rules, score, cost, latency,
 * sla-aware, lkgp), which sees only that tier's candidates.
 *
 * Guarantees:
 *   - Opt-in: needs the TAMARILLO_TIER_ROUTING_ENABLED flag AND `config.tierRouting.enabled`.
 *   - Fail-open: a timeout, non-2xx, bad answer or unreachable service resolves to "no tier"
 *     and routing stays exactly as it was. Never a 5xx.
 *   - Bounded: one POST per request under a hard timeout, plus a cooldown after a failure so
 *     an unreachable service costs one timeout per TAMARILLO_FAILURE_COOLDOWN_MS.
 *   - Minimal egress: only the head of the last user message's text leaves this process.
 *
 * Config: combo `config.tierRouting`, with `OMNIROUTE_TAMARILLO_URL` as the env fallback for
 * `baseUrl`. Service: POST {baseUrl}/v1/classify (tamarillo-router).
 */
import { classifyTier } from "../tierResolver.ts";

export const TIERS = ["weak", "medium", "strong"] as const;
export type Tier = (typeof TIERS)[number];

export const TAMARILLO_FLAG = "TAMARILLO_TIER_ROUTING_ENABLED";
export const TAMARILLO_DEFAULT_BASE_URL = "http://127.0.0.1:20190";
export const TAMARILLO_DEFAULT_TIMEOUT_MS = 500;
export const TAMARILLO_MIN_TIMEOUT_MS = 20;
export const TAMARILLO_MAX_TIMEOUT_MS = 2000;
/** After a failed call, skip the network for this long (per base URL). */
export const TAMARILLO_FAILURE_COOLDOWN_MS = 30_000;
/** The service truncates to 2,048 tokens itself; a pasted log need not travel whole. */
export const TAMARILLO_MAX_TEXT_CHARS = 16_000;

export interface TierRoutingConfig {
  baseUrl?: string;
  timeoutMs: number;
  /** `p_strong` cutoffs sent per request; omitted ones use the service defaults. */
  mediumThreshold?: number;
  strongThreshold?: number;
  /** Raise the tier to at least what the rule-based complexity classifier recommends. */
  ruleFloor: boolean;
  tiers: Record<Tier, string[]>;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readUnit(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
}

/** Parse `config.tierRouting`. Returns `undefined` unless it is an object with `enabled: true`. */
export function resolveTierRoutingConfig(raw: unknown): TierRoutingConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.enabled !== true) return undefined;

  const timeout = Number(record.timeoutMs);
  const timeoutMs = Number.isFinite(timeout)
    ? Math.min(TAMARILLO_MAX_TIMEOUT_MS, Math.max(TAMARILLO_MIN_TIMEOUT_MS, timeout))
    : TAMARILLO_DEFAULT_TIMEOUT_MS;

  let mediumThreshold = readUnit(record.mediumThreshold);
  let strongThreshold = readUnit(record.strongThreshold);
  // Inverted cutoffs would be a 400 from the service; drop both and let its defaults apply.
  if (
    mediumThreshold !== undefined &&
    strongThreshold !== undefined &&
    mediumThreshold > strongThreshold
  ) {
    mediumThreshold = undefined;
    strongThreshold = undefined;
  }

  const rawTiers =
    record.tiers && typeof record.tiers === "object" && !Array.isArray(record.tiers)
      ? (record.tiers as Record<string, unknown>)
      : {};
  const tiers = { weak: [], medium: [], strong: [] } as Record<Tier, string[]>;
  for (const tier of TIERS) {
    const list = rawTiers[tier];
    if (Array.isArray(list)) {
      tiers[tier] = list.map(readString).filter((s): s is string => s !== undefined);
    }
  }

  return {
    baseUrl: readString(record.baseUrl),
    timeoutMs,
    mediumThreshold,
    strongThreshold,
    ruleFloor: record.ruleFloor === true,
    tiers,
  };
}

/** Normalize an operator-supplied origin; `undefined` for anything but an absolute http(s) URL. */
export function normalizeTamarilloBaseUrl(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim().replace(/\/+$/, "");
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Text of the last user message that carries text. Unlike a plain "last user message" read,
 * user turns that only hold tool results (Anthropic `tool_result` blocks) are skipped: they are
 * the agent's plumbing, not the request. Capped at TAMARILLO_MAX_TEXT_CHARS.
 */
export function extractClassifierText(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown } | null;
    if (!message || message.role !== "user") continue;
    const { content } = message;
    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .map((part) => {
          const record = part as { type?: unknown; text?: unknown } | null;
          const isText = record?.type === "text" || record?.type === "input_text";
          return isText && typeof record?.text === "string" ? record.text : "";
        })
        .filter(Boolean)
        .join("\n");
    }
    text = text.trim();
    if (text) return text.slice(0, TAMARILLO_MAX_TEXT_CHARS);
  }
  return null;
}

export interface TamarilloTransportInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

/** The HTTP seam: production uses safeOutboundFetch, tests inject a fake. */
export type TamarilloTransport = (url: string, init: TamarilloTransportInit) => Promise<Response>;

const defaultTransport: TamarilloTransport = async (url, init) => {
  // Lazy so this module stays free of the proxy/TLS fetch stack until the first call.
  const [{ safeOutboundFetch }, { getProviderOutboundGuard }] = await Promise.all([
    import("@/shared/network/safeOutboundFetch"),
    import("@/shared/network/outboundUrlGuardPolicy"),
  ]);
  return safeOutboundFetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    timeoutMs: init.timeoutMs,
    retry: false,
    guard: getProviderOutboundGuard(),
  });
};

export type TierClassification =
  { ok: true; tier: Tier; pStrong: number; ms: number } | { ok: false; reason: string };

export interface TierClassifierOptions {
  transport?: TamarilloTransport;
  /** Clock seam for the failure cooldown (tests). */
  now?: () => number;
}

export interface TierClassifier {
  classify(messages: unknown, config: TierRoutingConfig): Promise<TierClassification>;
}

export function createTierClassifier(options: TierClassifierOptions = {}): TierClassifier {
  const transport = options.transport ?? defaultTransport;
  const now = options.now ?? Date.now;
  const cooldownUntil = new Map<string, number>();

  return {
    async classify(messages, config) {
      const text = extractClassifierText(messages);
      if (!text) return { ok: false, reason: "request carries no user text" };

      const configured =
        readString(config.baseUrl) ?? readString(process.env.OMNIROUTE_TAMARILLO_URL);
      const baseUrl = configured
        ? normalizeTamarilloBaseUrl(configured)
        : TAMARILLO_DEFAULT_BASE_URL;
      if (!baseUrl) return { ok: false, reason: `invalid baseUrl ${configured}` };
      if ((cooldownUntil.get(baseUrl) ?? 0) > now()) {
        return { ok: false, reason: "cooling down after a failed call" };
      }

      const started = now();
      try {
        const body: Record<string, unknown> = { text };
        if (config.mediumThreshold !== undefined) body.medium_threshold = config.mediumThreshold;
        if (config.strongThreshold !== undefined) body.strong_threshold = config.strongThreshold;
        const response = await transport(`${baseUrl}/v1/classify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          timeoutMs: config.timeoutMs,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as { tier?: unknown; p_strong?: unknown } | null;
        const tier = data?.tier;
        if (typeof tier !== "string" || !(TIERS as readonly string[]).includes(tier)) {
          throw new Error("malformed response");
        }
        const pStrong = typeof data?.p_strong === "number" ? data.p_strong : Number.NaN;
        return { ok: true, tier: tier as Tier, pStrong, ms: now() - started };
      } catch (err) {
        cooldownUntil.set(baseUrl, now() + TAMARILLO_FAILURE_COOLDOWN_MS);
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TamarilloTier] classify failed (${message}); skipping tier routing for ${TAMARILLO_FAILURE_COOLDOWN_MS / 1000}s`
        );
        return { ok: false, reason: `call failed: ${message}` };
      }
    },
  };
}

export const defaultTierClassifier = createTierClassifier();

/** `chosen` first, then stronger tiers (nearest first), then weaker tiers (nearest first). */
export function tierPreference(chosen: Tier): Tier[] {
  const i = TIERS.indexOf(chosen);
  return [chosen, ...TIERS.slice(i + 1), ...TIERS.slice(0, i).reverse()];
}

const FLOOR_RANK: Record<string, number> = { free: 0, cheap: 1, premium: 2 };

/** Raise `tier` to at least the rule classifier's recommended minimum (free|cheap|premium). */
export function applyRuleFloor(tier: Tier, minTier: string | undefined): Tier {
  const floor = minTier === undefined ? undefined : FLOOR_RANK[minTier];
  return floor !== undefined && floor > TIERS.indexOf(tier) ? TIERS[floor] : tier;
}

export interface TierTarget {
  provider: string;
  modelStr: string;
}

/**
 * Map a target to its tier. Explicit lists win: a model listed in none of them has no tier
 * (it is tried only after every tiered model). With all three lists empty, tiers come from
 * the price class: free -> weak, cheap -> medium, premium -> strong.
 */
export function createTierResolver(config: TierRoutingConfig): (target: TierTarget) => Tier | null {
  const explicit = new Map<string, Tier>();
  for (const tier of TIERS) for (const id of config.tiers[tier]) explicit.set(id, tier);

  if (explicit.size === 0) {
    const byPrice = { free: "weak", cheap: "medium", premium: "strong" } as const;
    return ({ provider, modelStr }) => {
      try {
        const model = modelStr.startsWith(`${provider}/`)
          ? modelStr.slice(provider.length + 1)
          : modelStr;
        return byPrice[classifyTier(provider, model).tier];
      } catch {
        return null;
      }
    };
  }
  return ({ provider, modelStr }) =>
    explicit.get(modelStr) ?? explicit.get(`${provider}/${modelStr}`) ?? null;
}

/** Stable sort by `tierPreference(chosen)`; models with no tier go last. */
export function orderByTier<T>(
  items: T[],
  tierOf: (item: NoInfer<T>) => Tier | null,
  chosen: Tier
): T[] {
  const preference = tierPreference(chosen);
  return items
    .map((item, index) => {
      const tier = tierOf(item);
      return { item, index, rank: tier === null ? preference.length : preference.indexOf(tier) };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.item);
}

/**
 * The items of the first tier in `tierPreference(chosen)` that has any, or `items` unchanged
 * when none of them has a tier (so a combo with no usable tier data keeps today's pool).
 */
export function firstTierSubset<T>(
  items: T[],
  tierOf: (item: NoInfer<T>) => Tier | null,
  chosen: Tier
): { items: T[]; tier: Tier | null } {
  for (const tier of tierPreference(chosen)) {
    const subset = items.filter((item) => tierOf(item) === tier);
    if (subset.length > 0) return { items: subset, tier };
  }
  return { items, tier: null };
}
