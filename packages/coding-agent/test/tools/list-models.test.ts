import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ListModelsTool } from "@oh-my-pi/pi-coding-agent/tools/list-models";
import { toolSession } from "../helpers/tcodingagen12";

const fast = createMockModel({ id: "fast" });
const strong = createMockModel({ id: "strong" });
const uncredentialed = createMockModel({ provider: "nokey", id: "locked" });
const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const chat = [strong, fast];
const registry = {
	getAll: () => [strong, fast, uncredentialed, painter],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, painter]),
	isBackgroundRefreshPending: () => false,
	awaitBackgroundRefresh: async () => {},
};

async function listModels(settings: Settings, filter?: string) {
	const session = toolSession({
		settings,
		modelRegistry: registry as unknown as ToolSession["modelRegistry"],
	});
	const result = await new ListModelsTool(session).execute("call", filter === undefined ? {} : { filter });
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	return { text, details: result.details! };
}

describe("list_models", () => {
	it("lists credentialed chat models as exact provider/id and nothing else", async () => {
		const { text, details } = await listModels(Settings.isolated());
		expect(details.models).toEqual(["mock/fast", "mock/strong"]);
		expect(text).toContain("  mock/fast\n");
		expect(text).toContain("  mock/strong\n");
		expect(text).not.toContain("nokey/locked");
		expect(text).not.toContain("mock/painter");
	});

	it("shows chat role presets with what they resolve to", async () => {
		const { text, details } = await listModels(Settings.isolated({ modelRoles: { smol: "mock/fast" } }));
		expect(text).toContain("Role presets:");
		expect(text).toContain("  smol → mock/fast\n");
		expect(details.roles.find(preset => preset.role === "smol")).toEqual({
			role: "smol",
			configured: true,
			selector: "mock/fast",
		});
		expect(details.roles.some(preset => preset.role === "image")).toBe(false);
	});

	it("marks a role preset with no spawnable model", async () => {
		const { text } = await listModels(Settings.isolated({ modelRoles: { smol: "nokey/locked" } }));
		expect(text).toContain("  smol → (no available model)\n");
	});

	it("filters models by a case-insensitive substring of provider/id", async () => {
		const { text, details } = await listModels(Settings.isolated(), "STRO");
		expect(details.models).toEqual(["mock/strong"]);
		expect(details.total).toBe(2);
		expect(text).toContain("(1 of 2)");
		expect(text).not.toContain("  mock/fast\n");
	});

	it("says when task.perCallModel disables per-call model everywhere", async () => {
		const { text, details } = await listModels(Settings.isolated({ "task.perCallModel": "off" }));
		expect(details.perCallModel).toEqual({ task: false, eval: false });
		expect(text).toContain("disabled by task.perCallModel");
	});
});
