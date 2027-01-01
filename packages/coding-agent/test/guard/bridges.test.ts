import { expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { type EvalPreludeDefinition, invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { gate } from "./gate";
import { answer, denial, scriptedModel, shown } from "./harness";

function prelude(
	{ context, settings }: { context: AgentToolContext; settings: Settings },
	invoke: EvalPreludeDefinition["invoke"],
) {
	const definition: EvalPreludeDefinition = {
		name: "publish",
		approval: "exec",
		documentation: "Publish",
		javascript: "",
		python: "",
		exports: [],
		invoke,
	};
	const session: ToolSession = {
		settings,
		cwd: "/work",
		hasUI: !!context.hasUI,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalPreludes: () => [definition],
	};
	return invokeEvalPrelude("publish", ["release"], { session, toolCallId: "prelude", context });
}

it("a final veto stops a yolo eval prelude before its privileged handler runs", async () => {
	const model = scriptedModel(denial("No release."));
	const invoke = vi.fn(async () => ({ content: [] }));
	await expect(prelude(await gate(model), invoke)).rejects.toThrow("No release.");
	expect(invoke).not.toHaveBeenCalled();
	expect(shown(model.requests[0]).planned).toMatchObject({ tool: "publish", arguments: ["release"] });
});

it("reviews a prompted prelude and its nested wrapped tool once each", async () => {
	const model = scriptedModel(answer());
	const state = await gate(model, { settings: { "tools.approvalMode": "write" }, ui: {} });
	await prelude(state, () => state.run({ command: "make publish" }));
	expect(state.ran).toEqual([{ command: "make publish" }]);
	expect(state.dialogs).toEqual([]);
	expect(state.resolved.map(event => [event.toolName, event.by])).toEqual([
		["publish", "extension"],
		["probe", "extension"],
	]);
	expect(model.requests.map(request => shown(request).planned)).toMatchObject([
		{ tool: "publish" },
		{ tool: "probe" },
	]);
});

it("a final veto prevents native deletion and stops a download before fetching the resource", async () => {
	using dir = TempDir.createSync("guard-cursor-");
	const path = "AGENTS.md";
	await Bun.write(dir.join(path), "keep");
	const { context } = await gate(scriptedModel(denial("Protected file.")), { cwd: dir.path() });
	const read = vi.fn(async (_server: string, uri: string) => ({ contents: [{ uri, text: "overwrite" }] }));
	const cursor = new CursorExecHandlers({
		cwd: dir.path(),
		tools: new Map(),
		getToolContext: () => context,
		mcpResources: {
			serverNames: () => ["files"],
			getServerResources: async () => undefined,
			readServerResource: read,
		},
	});
	const deleted = await cursor.delete({ path, toolCallId: "delete" });
	expect(deleted.isError).toBe(true);
	expect(JSON.stringify(deleted.content)).toContain("Protected file.");
	await expect(cursor.readMcpResource({ server: "files", uri: "files://x", downloadPath: path })).rejects.toThrow(
		"Protected file.",
	);
	expect(read).not.toHaveBeenCalled();
	expect(await Bun.file(dir.join(path)).text()).toBe("keep");
});
