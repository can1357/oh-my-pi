/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { fullscreenMenuView } from "../../../../src/modes/controllers/selector-views";
import { mountLayer } from "../../../helpers/layer-terminal";
import { nativeShell } from "../../../helpers/native-shell";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelBrowserSource } from "../../../../src/modes/view-model/overlays/model-browser";
import {
	AgentsHub,
	type AgentsHubDeps,
	type AgentsHubHandle,
	type HubAgent,
} from "../../../../src/ui/overlays/pickers/agents-hub";

const sonnet = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	thinking: { mode: "budget", efforts: [Effort.Low, Effort.Medium, Effort.High] },
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 8192,
} as Parameters<typeof buildModel>[0]);

const SPEC = JSON.stringify({
	identifier: "code-reviewer",
	whenToUse: "Use this agent when reviewing diffs for regressions and style",
	systemPrompt: `You review code.\n\n- Be strict\n- Be kind\n日本語 line\n${"long line ".repeat(30)}`,
});

function deps(variant: "normal" | "empty" | "error"): AgentsHubDeps {
	const agents = (): HubAgent[] => [
		{
			name: "dev",
			description: "Development agent",
			systemPrompt: "Do dev things",
			source: "project",
			disabled: false,
			filePath: "/home/u/.omp/agents/dev.md",
		},
		{
			name: "scout",
			description: "Read-only research with a very long description that overflows narrow panes 日本語",
			systemPrompt: "",
			source: "bundled",
			disabled: true,
			overrideModel: "anthropic/claude-sonnet-4-5",
		},
		{
			name: "task",
			description: "Generic task agent",
			systemPrompt: "",
			source: "bundled",
			disabled: false,
			advisorOverride: "on",
			prewalkOverride: "off",
		},
		{ name: "ü-user", description: "User agent", systemPrompt: "Prompt", source: "user", disabled: false },
	];
	const browserSource = {
		revision: 0,
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: [],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: (role: string) => ({ name: role, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	} as unknown as ModelBrowserSource;
	return {
		browserSource,
		loadAgents: async () => {
			if (variant === "error") throw new Error("agents dir unreadable");
			return variant === "empty" ? [] : agents();
		},
		getAvailableModels: () => [sonnet],
		effectiveModelPatterns: agent => (agent.overrideModel ? [agent.overrideModel] : []),
		resolvePatterns: patterns => (patterns.length ? "anthropic/claude-sonnet-4-5" : undefined),
		effectivePrewalkPattern: agent => (agent.prewalkOverride === "on" ? "@smol" : undefined),
		effectiveAdvisorPattern: agent => (agent.advisorOverride === "on" ? "@advisor" : undefined),
		setAgentDisabled: () => {},
		setAgentOverride: () => {},
		generateAgent: async (_description, onText) => {
			onText('{"identifier":');
			onText(' "code-reviewer" …');
			return SPEC;
		},
		saveAgent: async () => "/home/u/.omp/agents/code-reviewer.md",
	};
}

/** A native shell showing the hub over `host` in its fullscreen menu, loaded once. */
async function showHub(host: AgentsHubDeps) {
	const ui = await nativeShell();
	let hub!: AgentsHubHandle;
	ui.shell.overlays.show(() =>
		fullscreenMenuView(
			"agents-dashboard",
			<AgentsHub deps={host} rows={() => 30} onCancel={() => {}} ref={h => void (hub = h)} />,
		),
	);
	await hub.reload();
	return { ui, reload: () => hub.reload(), [Symbol.asyncDispose]: () => ui[Symbol.asyncDispose]() };
}

test("native /agents selection targets the clicked agent in its fullscreen menu", async () => {
	const changed: string[] = [];
	const host = deps("normal");
	host.setAgentDisabled = (name, { disabled }) => changed.push(`${name}:${disabled}`);
	await using shown = await showHub(host);
	const { ui } = shown;
	const picker = ui.node("picker");
	const props = (): TspPickerProps => ui.node("picker").p;
	const target = props().items!.find(item => item.id === "agent:bundled:scout")!;
	ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: target.id });
	expect(props().selected).toBe(target.id);
	expect(props().strip).toBeFalsy();
	const toggle = props().actions!.find(action => action.label === "Toggle")!;
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: toggle.id });
	expect(changed).toEqual(["scout:false"]);
	ui.send({ ev: "activate", sf: ui.sf, id: picker.id, item: target.id });
	expect(props().strip?.label).toBe("scout");
});

test("the terminal's cursor is only on the field that takes the keys", async () => {
	let hub!: AgentsHubHandle;
	const layer = mountLayer(
		() => <AgentsHub deps={deps("normal")} rows={() => 30} onCancel={() => {}} ref={h => void (hub = h)} />,
		{ columns: 100, rows: 30 },
	);
	try {
		await hub.reload();
		const beforeCursor = () => {
			const rows = layer.lines();
			const cursor = layer.term.cursor();
			return cursor && rows[cursor.row]!.slice(0, cursor.col);
		};
		layer.handleInput("dev");
		expect(beforeCursor()).toEndWith("search: dev");
		layer.press("enter");
		expect(layer.text()).toContain("dev →");
		expect(beforeCursor()).toBeNull();

		layer.press("escape", "escape", "down", "down", "down", "down", "enter");
		layer.term.focus(layer.term.surface.layer()[0]!); // the create form is a new node
		// The caret's own glyph in the text is not the caret.
		layer.handleInput("a▏b");
		expect(beforeCursor()).toEndWith("> a▏b");
	} finally {
		layer.dispose();
	}
});

test("model preview reuses only the current selection and settings revision, including unresolved models", async () => {
	const host = deps("normal");
	let revision = 0;
	host.browserSource = {
		...host.browserSource,
		get revision() {
			return revision;
		},
	};
	const resolved: string[] = [];
	host.effectiveModelPatterns = agent => [agent.name];
	host.resolvePatterns = patterns => {
		resolved.push(...patterns);
		return undefined;
	};
	await using shown = await showHub(host);
	const { ui, reload } = shown;
	const { id } = ui.node("picker");
	const select = (item: string) => ui.send({ ev: "select", sf: ui.sf, id, item });
	select("agent:bundled:scout");
	select("agent:bundled:scout");
	expect(resolved).toEqual(["dev", "scout"]);
	revision++;
	select("agent:bundled:scout");
	select("agent:project:dev");
	select("agent:bundled:scout");
	await reload();
	ui.node("picker");
	expect(resolved).toEqual(["dev", "scout", "scout", "dev", "scout", "scout"]);
});
