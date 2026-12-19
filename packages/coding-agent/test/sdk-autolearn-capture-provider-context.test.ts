import { afterEach, expect, it, vi } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import * as fs from "node:fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SnapcompactInlineTransformer } from "@oh-my-pi/pi-coding-agent/session/snapcompact-inline";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => vi.restoreAllMocks());

/** A custom OpenAI-compatible provider, so no bundled catalog row decides the request path. */
const PROXY = {
	baseUrl: "https://capture-proxy.example/v1",
	api: "openai-completions",
	auth: "none",
	models: [{ id: "flash", contextWindow: 128_000, maxTokens: 16_384 }],
};
/** Opening of the auto-learn capture prompt (`autolearn-nudge-autocontinue.md`). */
const CAPTURE_MARKER = "Automated capture turn";

it("runs the primary's snapcompact transform on the auto-learn capture request", async () => {
	await using kit = new LeanSessionKit("pi-autolearn-capture-context-", {
		registry: (authStorage, modelsPath) => {
			// The registry reads its config as it is built, before any await could write it.
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath, { cacheDbPath: ":memory:" });
		},
	});
	const captured = Promise.withResolvers<void>();
	const bodies = captureFetchBodies(sent => sent.some(body => body.includes(CAPTURE_MARKER)) && captured.resolve(), {
		url: PROXY.baseUrl,
	});
	vi.spyOn(SnapcompactInlineTransformer.prototype, "transform").mockImplementation(
		async (context: Context): Promise<Context> => ({
			...context,
			systemPrompt: [...(context.systemPrompt ?? []), "snapcompact-ran"],
		}),
	);
	const session = await kit.start({
		settings: Settings.isolated({
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
		}),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
	});
	await session.sendUserMessage("hello");
	// The capture runs in the background after the primary turn ends.
	await captured.promise;

	const primary = bodies.find(body => body.includes("hello") && !body.includes(CAPTURE_MARKER));
	const capture = bodies.find(body => body.includes(CAPTURE_MARKER));
	expect(primary).toContain("snapcompact-ran");
	expect(capture).toContain("snapcompact-ran");
});
