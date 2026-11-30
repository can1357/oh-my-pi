import { afterEach, expect, it, vi } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SnapcompactInlineTransformer } from "@oh-my-pi/pi-coding-agent/session/snapcompact-inline";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => vi.restoreAllMocks());

it("runs the primary's snapcompact transform on the auto-learn capture request", async () => {
	await using kit = new LeanSessionKit("@pi-autolearn-capture-context-", { keys: ["venice"] });
	const captured = Promise.withResolvers<void>();
	const bodies = captureFetchBodies(sent => sent.length === 2 && captured.resolve());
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
		model: getBundledModel("venice", "deepseek-v4-1-flash"),
	});
	await session.sendUserMessage("hello");
	// The capture runs in the background after the primary turn ends.
	await captured.promise;

	const [primary, capture] = bodies;
	expect(primary).toContain("snapcompact-ran");
	expect(capture).toContain("snapcompact-ran");
});
