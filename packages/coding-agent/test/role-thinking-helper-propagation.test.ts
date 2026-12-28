import { afterEach, expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { generateCommitMessage } from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { getTestModel } from "./helpers/model-fixtures";

afterEach(() => vi.restoreAllMocks());

function setup(reply: string, { reasoning = true, smol = "@default:minimal", absent = "" } = {}) {
	const bundled = getTestModel("anthropic", test => test.id === "claude-sonnet-4-5");
	const model = { ...bundled, reasoning };
	const settings = Settings.isolated({ modelRoles: { default: `${model.provider}/${model.id}:high`, smol } });
	const registry = {
		getAvailable: () => [model],
		getAll: () => (absent ? [model, { ...model, id: absent }] : [model]),
		getApiKey: async () => "test-key",
		resolver: () => async () => "test-key",
	};
	const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage(reply));
	return { settings, registry: registry as never, request: () => complete.mock.calls.at(-1)?.[2] };
}

it.each([[true], [false]])(
	"keeps the commit budget safe and sends smol-role thinking when supported (%s)",
	async reasoning => {
		const fixture = setup("fix scope handling", reasoning ? { reasoning } : { reasoning, smol: "@default" });
		const message = await generateCommitMessage("diff --git a/x b/x\n+change\n", fixture.registry, fixture.settings);
		expect(message).toBe("fix scope handling");
		expect(fixture.request()).toMatchObject({ maxTokens: 1024 });
		if (reasoning) expect(fixture.request()?.reasoning).toBe(ai.Effort.Minimal);
	},
);

it("sends no thinking level for a commit role that is the id of an unavailable model", async () => {
	const fixture = setup("fix scope handling", {
		smol: "anthropic/claude-sonnet-4-5:low",
		absent: "claude-sonnet-4-5:low",
	});
	await generateCommitMessage("diff --git a/x b/x\n+change\n", fixture.registry, fixture.settings);
	expect(fixture.request()).toMatchObject({ maxTokens: 1024 });
	expect(fixture.request()?.reasoning).toBeUndefined();
});

it("disables reasoning for titles even with an explicit smol effort", async () => {
	const fixture = setup("<title>Investigate resolver</title>");
	expect(await generateSessionTitle("Investigate resolver", fixture.registry, fixture.settings)).toBe(
		"Investigate resolver",
	);
	expect(fixture.request()).toMatchObject({ disableReasoning: true });
});
