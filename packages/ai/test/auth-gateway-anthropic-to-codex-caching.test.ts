/**
 * E2E: an Anthropic Messages request served by an OpenAI Codex backend must
 * reach Codex with a stable cache identity and map its cached tokens back to
 * `cache_read_input_tokens`. Runs with `E2E=1` and a reachable gateway.
 */
import { describeCachingE2E } from "./helpers/tai7";

await describeCachingE2E({
	title: "anthropic-messages → openai-codex caching",
	wire: "messages",
	model: Bun.env.OMP_E2E_CODEX_MODEL ?? "gpt-5.3-codex",
});
