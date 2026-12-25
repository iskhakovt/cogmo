/**
 * How much work a Claude model puts into a response, thinking included —
 * `model_providers.effort`, which `AnthropicProvider` sends as
 * `output_config.effort` on every request for the model (see
 * design/providers.md → Effort). Which levels a model takes is Anthropic's to
 * say: it answers one it doesn't with a 400.
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];
