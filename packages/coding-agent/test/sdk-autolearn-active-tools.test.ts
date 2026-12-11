import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// An explicit `toolNames` whitelist would drop force-included tools from the active set, so the SDK must
// re-activate them (mirroring the `yield` invariant), or guidance points at a tool the model cannot call.
describe("createAgentSession force-included tool activation", () => {
	const kit = new LeanSessionKit("pi-autolearn-active-");
	afterAll(() => kit[Symbol.asyncDispose]());

	it.each<{
		name: string;
		settings: Record<string, unknown>;
		options: Partial<CreateAgentSessionOptions>;
		active: string[];
		inactive?: string[];
	}>([
		{
			name: "activates manage_skill in a restricted auto-learn session",
			settings: { "autolearn.enabled": true },
			options: { toolNames: ["read"] },
			active: ["read", "manage_skill"],
		},
		{
			name: "omits manage_skill from a restricted session when auto-learn is off",
			settings: {},
			options: { toolNames: ["read"] },
			active: ["read"],
			inactive: ["manage_skill"],
		},
		{
			name: "activates checkpoint with an explicit rewind",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["rewind"], requireYieldTool: true },
			active: ["checkpoint", "rewind"],
		},
		{
			name: "activates rewind with an explicit checkpoint in a restricted session",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["checkpoint"], requireYieldTool: true, restrictToolNames: true },
			active: ["checkpoint", "rewind"],
		},
	])("$name", async ({ settings, options, active, inactive = [] }) => {
		const names = (await kit.start({ settings: Settings.isolated(settings), ...options })).getActiveToolNames();
		for (const name of active) expect(names).toContain(name);
		for (const name of inactive) expect(names).not.toContain(name);
	});

	it("initializes the selected memory backend before an auto-learn session can run", async () => {
		const session = await kit.start({
			settings: Settings.isolated({
				"autolearn.enabled": true,
				"memory.backend": "hindsight",
				"hindsight.apiUrl": "http://127.0.0.1:1",
				"hindsight.mentalModelsEnabled": false,
			}),
			toolNames: ["read"],
		});
		expect(session.getHindsightSessionState()).toBeDefined();
	});
});

describe("createAgentSession search_mental_models activation", () => {
	const kit = new LeanSessionKit("pi-mental-models-active-");
	afterEach(() => vi.restoreAllMocks());
	afterAll(() => kit[Symbol.asyncDispose]());

	// Auto-learn awaits the memory backend startup, so the Hindsight state exists before the first call.
	const hindsightSettings = () =>
		Settings.isolated({
			"memory.backend": "hindsight",
			"hindsight.apiUrl": "http://127.0.0.1:1",
			"hindsight.mentalModelsEnabled": false,
			"autolearn.enabled": true,
		});
	const text = (result: AgentToolResult): string =>
		result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
	const mounted = (session: AgentSession): string[] => session.getToolCommandEntries().map(entry => entry.name);
	const stubSearch = (session: AgentSession) => {
		const state = session.getHindsightSessionState();
		if (!state) throw new Error("expected Hindsight state");
		return vi
			.spyOn(state, "searchMentalModels")
			.mockResolvedValue([{ id: "mm-1", name: "Prefs", content: "Prefers tabs.", score: 0.9 }]);
	};

	it("mounts the force-included tool under bash for an explicit unrestricted list and runs it", async () => {
		const session = await kit.start({ settings: hindsightSettings(), toolNames: ["bash"] });
		expect(session.getAllToolNames()).toContain("search_mental_models");
		expect(mounted(session)).toContain("search_mental_models");
		expect(session.getActiveToolNames()).not.toContain("search_mental_models");
		expect(session.systemPrompt.join("\n")).toContain("search_mental_models");

		const search = stubSearch(session);
		const bash = session.getToolByName("bash");
		if (!bash) throw new Error("expected bash");
		const result = await bash.execute("mm-cmd", {
			command: `search_mental_models --json '{"query":"tabs","limit":2}'`,
		});
		expect(search.mock.calls[0]?.slice(0, 2)).toEqual(["tabs", 2]);
		expect(text(result)).toContain("Found 1 mental model");
		expect(text(result)).toContain("Prefs (mm-1)");
	});

	it("presents the force-included tool top-level when the explicit list has no bash", async () => {
		const session = await kit.start({ settings: hindsightSettings(), toolNames: ["read"] });
		expect(session.getActiveToolNames()).toContain("search_mental_models");
		expect(mounted(session)).toEqual([]);

		const search = stubSearch(session);
		const tool = session.getToolByName("search_mental_models");
		if (!tool) throw new Error("expected search_mental_models");
		expect(text(await tool.execute("mm-top", { query: "tabs" }))).toContain("Found 1 mental model");
		expect(search.mock.calls[0]?.slice(0, 2)).toEqual(["tabs", undefined]);
	});

	it("keeps an explicitly requested search_mental_models top-level beside bash", async () => {
		const session = await kit.start({
			settings: hindsightSettings(),
			toolNames: ["bash", "search_mental_models"],
		});
		expect(session.getActiveToolNames()).toContain("search_mental_models");
		expect(mounted(session)).not.toContain("search_mental_models");
	});

	it("never widens a restricted list with search_mental_models", async () => {
		const session = await kit.start({
			settings: hindsightSettings(),
			toolNames: ["bash"],
			restrictToolNames: true,
		});
		expect(session.getAllToolNames()).not.toContain("search_mental_models");
		expect(session.getActiveToolNames()).toEqual(["bash"]);
		expect(session.getToolCommandEntries()).toEqual([]);
	});

	it("activates search_mental_models when a restricted list names it", async () => {
		const session = await kit.start({
			settings: hindsightSettings(),
			toolNames: ["bash", "search_mental_models"],
			restrictToolNames: true,
		});
		expect(session.getAllToolNames()).toEqual(["bash", "search_mental_models"]);
		expect(session.getActiveToolNames()).toEqual(["bash", "search_mental_models"]);
	});

	it("omits search_mental_models when Hindsight is not configured", async () => {
		const session = await kit.start({
			settings: Settings.isolated({ "memory.backend": "hindsight", "hindsight.apiUrl": "" }),
			toolNames: ["bash"],
		});
		expect(session.getAllToolNames()).not.toContain("search_mental_models");
		expect(mounted(session)).not.toContain("search_mental_models");
	});
});
