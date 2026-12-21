import { afterEach, describe, expect, test, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { createAgentsHubDeps } from "../src/modes/agents-hub-deps";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const extensionRoots: EffectiveExtensionRoots = {
	explicit: [],
	mode: "merge",
	configured: [],
	configuredLevel: "user",
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("agents hub dependencies", () => {
	test("does not charge automatic priority for the agent-creation architect", async () => {
		await using kit = new LeanSessionKit("agents-hub-", { keys: ["openai"] });
		const model = getBundledModel("openai", "gpt-5.2")!;
		const settings = Settings.isolated({ "tier.autoFastMode": true, "compaction.enabled": false });
		const mock = createMockModel({ responses: [{ content: ["Agent specification"] }] });
		vi.spyOn(kit.modelRegistry, "refresh").mockResolvedValue(undefined);
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
		const result = await kit.create({ settings, model, toolNames: ["__none__"], bindProcessState: false });
		result.session.agent.streamFn = mock.stream;
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(result);
		const deps = createAgentsHubDeps(kit.dir.path(), settings, kit.modelRegistry, () => extensionRoots);

		await deps.generateAgent("Generate a release-notes agent", () => {});

		expect(mock.calls.map(call => call.options?.serviceTier)).toEqual([undefined]);
	});
});
