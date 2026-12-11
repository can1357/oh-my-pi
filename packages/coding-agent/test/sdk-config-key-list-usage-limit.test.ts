import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SOURCE = "sdk-config-key-list-usage-limit-test";
const PROVIDER = "mistral";
const QUOTA_ERROR = "429 usage_limit_reached: You've reached your plan limit. Try again in ~9701 min.";

describe("SDK usage limit recorded after a config-list entry served the request", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterCustomApis(SOURCE);
		await kit?.[Symbol.asyncDispose]();
	});

	it("blocks the entry that served the failed request", async () => {
		registerMockApi(SOURCE);
		const settings = Settings.isolated({
			"retry.enabled": false,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		kit = new LeanSessionKit("@pi-sdk-config-key-list-", {
			registry: (authStorage, modelsPath) => {
				fs.writeFileSync(
					modelsPath,
					`providers:\n  ${PROVIDER}:\n    apiKey:\n      - key-primary\n      - key-secondary\n`,
				);
				return new ModelRegistry(authStorage, modelsPath, { settings });
			},
		});
		const sentKeys: unknown[] = [];
		// Visible text before the error makes the request replay-unsafe, so the stream's
		// own auth retry does not rotate and the session records the limit afterwards.
		const model = createMockModel({
			provider: PROVIDER,
			id: "mistral-config-key-list-quota",
			handler: (_context, options) => {
				sentKeys.push(options?.apiKey);
				return { content: ["partial answer"], stopReason: "error", errorMessage: QUOTA_ERROR };
			},
		});
		const session = await kit.start({ model, settings, cacheWarming: "off" });
		const servingEntry = (await kit.authStorage.keys.getWithCredential(PROVIDER))?.configEntryId;
		expect(servingEntry).toBeString();
		const mark = vi.spyOn(kit.authStorage.limits, "markReached");
		const messages: AssistantMessage[] = [];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") messages.push(event.message);
		});

		await session.prompt("hello");
		await session.waitForIdle();

		expect(sentKeys[0]).toBe("key-primary");
		expect(mark).toHaveBeenCalledWith(
			PROVIDER,
			expect.anything(),
			expect.objectContaining({ configEntryId: servingEntry }),
		);
		expect(await kit.modelRegistry.getApiKeyForProvider(PROVIDER)).toBe("key-secondary");

		const failed = messages.find(message => message.stopReason === "error");
		expect(failed).toBeDefined();
		expect(JSON.stringify(failed)).not.toContain("key-primary");
		expect(Bun.inspect(failed)).not.toContain("key-primary");
	});
});
