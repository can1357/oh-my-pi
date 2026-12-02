import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { modelSpec } from "./helpers/tcatalog2";

const idleTimeout = (id: string, overrides: Partial<ModelSpec<"bedrock-converse-stream">> = {}) =>
	buildModel(modelSpec(id, "bedrock-converse-stream", "amazon-bedrock", overrides)).compat.streamIdleTimeoutMs;

// Bedrock ConverseStream sends no ping keepalives, so reasoning models that go quiet mid-thinking fell back
// to the generic 300s idle watchdog and died with "Provider stream stalled while waiting for the next event"
// (issue #4758's Bedrock variant, worst on the adaptive-thinking Fable/Opus 4.7+ family).
test.each([
	// Adaptive-thinking Claude: 900s.
	["global.anthropic.claude-fable-5", 900_000],
	["global.anthropic.claude-fable-5-20260120-v1:0", 900_000],
	["us.anthropic.claude-opus-4-8", 900_000],
	["us.anthropic.claude-sonnet-5", 900_000],
	["us.anthropic.claude-opus-5", 900_000],
	// Other reasoning models: 600s.
	["anthropic.claude-opus-4-6-v1", 600_000],
	["anthropic.claude-3-7-sonnet-20250219-v1:0", 600_000],
	["us.amazon.nova-premier-v1:0", 600_000],
])("Bedrock reasoning model %s widens the idle timeout to %d", (id, timeout) => {
	expect(idleTimeout(id)).toBe(timeout);
});

test("Bedrock non-reasoning models stay on the generic default and explicit compat wins", () => {
	expect(idleTimeout("anthropic.claude-3-5-haiku-20241022-v1:0", { reasoning: false })).toBeUndefined();
	expect(idleTimeout("global.anthropic.claude-fable-5", { compat: { streamIdleTimeoutMs: 120_000 } })).toBe(120_000);
	// 0 disables the idle watchdog entirely.
	expect(idleTimeout("global.anthropic.claude-fable-5", { compat: { streamIdleTimeoutMs: 0 } })).toBe(0);
});
