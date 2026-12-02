/**
 * E2E: an OpenAI Responses request served by an Anthropic backend must keep its
 * cached prefix across the translation and surface
 * `input_tokens_details.cached_tokens`. Runs with `E2E=1` and a reachable gateway.
 */
import { describeCachingE2E } from "./helpers/tai7";

await describeCachingE2E({
	title: "openai-responses → anthropic caching",
	wire: "responses",
	model: Bun.env.OMP_E2E_ANTHROPIC_MODEL ?? "claude-sonnet-4-5",
});
