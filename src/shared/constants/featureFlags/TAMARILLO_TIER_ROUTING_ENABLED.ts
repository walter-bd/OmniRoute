import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TAMARILLO_TIER_ROUTING_ENABLED",
  label: "Combo: Tamarillo Tier Routing Calls Its Classifier",
  description:
    "Let auto combos with tier routing enabled ask a Tamarillo prompt-complexity service (a local tamarillo-router, default http://127.0.0.1:20190) whether each request needs a weak, medium or strong model tier before the router strategy picks the model inside that tier. Every routed request then sends the head of the last user message (at most 16000 characters) to the configured service URL. Off by default: tier routing combos make no call and route as they did without it.",
  descriptionI18nKey: "featureFlagTamarilloTierRoutingEnabledDescription",
  category: "runtime",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "caution",
} satisfies FeatureFlagDefinition;
