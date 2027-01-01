import { afterEach, beforeEach } from "bun:test";
import { saveEnv } from "./t-coding-agen-41";

const ROUTING_KEYS = ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_FOUNDRY", "FOUNDRY_BASE_URL"] as const;

/**
 * Neutralize `ANTHROPIC_BASE_URL` and Foundry mode for the calling test file.
 *
 * Either one reroutes the effective Anthropic endpoint, and every
 * "official endpoint" behavior — eager tool-input streaming, long cache
 * retention, the Cowork TLS profile, the Claude Code session header — switches
 * off once requests go elsewhere. A contributor running a gateway, or running the
 * suite from inside another agent, otherwise sees these tests fail on a clean
 * checkout. Tests that exercise gateway routing set the variables explicitly
 * with `withEnv` inside the test body, which still wins over this reset.
 */
export function withOfficialAnthropicEndpoint(): void {
	let restore: () => void;
	beforeEach(() => {
		restore = saveEnv(ROUTING_KEYS);
		for (const key of ROUTING_KEYS) delete process.env[key];
	});
	afterEach(() => restore());
}
