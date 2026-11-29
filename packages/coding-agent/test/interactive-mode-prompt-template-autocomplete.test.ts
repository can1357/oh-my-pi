/**
 * Issue #2462: prompt templates discovered from `cwd/.omp/prompts/` were never
 * surfaced in the slash-command autocomplete picker. The runtime expansion in
 * `AgentSession.prompt()` worked, but `InteractiveMode.refreshSlashCommandState`
 * never passed `session.promptTemplates` into the autocomplete provider.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";

function makeTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `Fake ${name}`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
}

/**
 * Wrap `current` the way a well-behaved pi extension does: contribute items for
 * its own trigger prefix, delegate everything else to the wrapped provider.
 */
function makeWrappingFactory(tag: string): (current: AutocompleteProvider) => AutocompleteProvider {
	return current => ({
		async getSuggestions(lines, cursorLine, cursorCol) {
			const line = lines[cursorLine] ?? "";
			if (line.startsWith("##")) {
				const base = await current.getSuggestions(lines, cursorLine, cursorCol);
				return {
					items: [...(base?.items ?? []), { value: tag, label: tag }],
					prefix: base?.prefix ?? line.slice(0, cursorCol),
				};
			}
			return current.getSuggestions(lines, cursorLine, cursorCol);
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
	});
}

describe("InteractiveMode prompt-template autocomplete (#2462)", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let model: Model<Api>;
	let tools: AgentTool[];
	let originalHome: string | undefined;
	let mode: InteractiveMode | undefined;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		// One empty temp dir doubles as the project cwd and the (isolated) home
		// directory. Pointing $HOME here keeps `refreshSlashCommandState`'s capability
		// scan off the real home dir — that scan was the per-test latency and a source
		// of nondeterminism (it picked up whatever slash commands / plugins happened to
		// live in the developer's or CI's home).
		tempDir = TempDir.createSync("@pi-prompt-template-autocomplete-");
		originalHome = process.env.HOME;
		process.env.HOME = tempDir.path();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		cfgStartupQuiet.set(Settings.instance, true);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		// ModelRegistry (bundled-model load) and the resolved model are immutable across
		// these tests, so build them once rather than per test.
		registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		model = modelOrThrow(registry, "claude-sonnet-4-5");
		tools = [makeTool("read")];
	});

	beforeEach(() => {
		// Re-assert the home seam each test (afterEach's restoreAllMocks clears it).
		// os.homedir() is what the capability loader reads to locate user-level slash
		// commands; aiming it at the empty temp home makes discovery fast and
		// deterministic regardless of the real home's contents.
		vi.spyOn(os, "homedir").mockReturnValue(tempDir.path());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		mode = undefined;
		session = undefined;
	});

	afterAll(() => {
		authStorage?.close();
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	function modelOrThrow(registry: ModelRegistry, id: string): Model<Api> {
		const model = registry.find("anthropic", id);
		if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
		return model;
	}

	function createHarness(templates: PromptTemplate[]): { mode: InteractiveMode; session: AgentSession } {
		// SessionManager and AgentSession can't be shared: AgentSession.dispose() closes
		// its SessionManager, so each test gets a fresh pair. They're cheap (in-memory)
		// next to the hoisted ModelRegistry/AuthStorage/temp-dir setup.
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `active-${Bun.nanoseconds()}`));
		const created = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools,
					messages: [],
					thinkingLevel: Effort.Medium,
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			promptTemplates: templates,
		});
		const createdMode = new InteractiveMode(
			created,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		session = created;
		mode = createdMode;
		return { mode: createdMode, session: created };
	}

	function captureAutocompleteProvider(target: InteractiveMode): { current: AutocompleteProvider | undefined } {
		const slot: { current: AutocompleteProvider | undefined } = { current: undefined };
		// The mode hands the composer its own provider (with inline hints); the composer's type is narrower.
		vi.spyOn(target.composer, "setAutocomplete").mockImplementation(provider => {
			slot.current = provider as AutocompleteProvider | undefined;
		});
		return slot;
	}

	async function fetchSlashSuggestions(provider: AutocompleteProvider, query: string): Promise<string[]> {
		const result = await provider.getSuggestions([query], 0, query.length);
		if (!result) return [];
		return result.items.map(item => item.value);
	}

	async function fetchSlashItems(provider: AutocompleteProvider, query: string) {
		const result = await provider.getSuggestions([query], 0, query.length);
		return result?.items ?? [];
	}

	it("includes discovered prompt templates in slash-command autocomplete", async () => {
		const created = createHarness([
			{
				name: "review",
				description: "Review code for bugs (project)",
				content: "Please review the following code:\n",
				source: "(project)",
			},
		]);
		const slot = captureAutocompleteProvider(created.mode);

		await created.mode.refreshSlashCommandState(tempDir.path());

		const provider = slot.current;
		expect(provider).toBeDefined();

		// Empty `/` shows the full menu.
		const all = await fetchSlashSuggestions(provider!, "/");
		expect(all).toContain("review");

		// Fuzzy prefix `/rev` also surfaces the template.
		const prefixMatches = await fetchSlashSuggestions(provider!, "/rev");
		expect(prefixMatches).toContain("review");
	});

	it("shows session-backed builtin status descriptions in slash-command autocomplete", async () => {
		const created = createHarness([]);
		const providerSlot = captureAutocompleteProvider(created.mode);

		await created.mode.refreshSlashCommandState(tempDir.path());
		const initial = (await fetchSlashItems(providerSlot.current!, "/switch")).find(item => item.value === "switch");
		expect(initial?.description).toBe(`Model: anthropic/${model.id}`);

		await created.session.setModelTemporary(modelOrThrow(registry, "claude-opus-4-5"));
		const switched = (await fetchSlashItems(providerSlot.current!, "/switch")).find(item => item.value === "switch");
		expect(switched?.description).toBe("Model: anthropic/claude-opus-4-5");
	});

	it("normalizes file-command hints before autocomplete renders them", async () => {
		const created = createHarness([]);
		const providerSlot = captureAutocompleteProvider(created.mode);

		await created.mode.refreshSlashCommandState(tempDir.path(), [
			{
				name: "git-sync",
				description: "Sync branches",
				content: "body",
				source: "test",
				argumentHint: "[base\tbranch]\n[next]",
			},
		]);

		const provider = providerSlot.current;
		expect(provider).toBeDefined();
		const item = (await fetchSlashItems(provider!, "/git-sync")).find(candidate => candidate.value === "git-sync");
		const inlineHint = provider!.getInlineHint?.(["/git-sync "], 0, "/git-sync ".length);

		expect(item?.description).toContain("[next] - Sync branches");
		expect(item?.description).not.toMatch(/[\t\r\n]/);
		expect(inlineHint).toContain("[next]");
		expect(inlineHint).not.toMatch(/[\t\r\n]/);
	});

	it("does not duplicate templates whose names collide with builtin slash commands", async () => {
		const created = createHarness([
			{
				name: "exit",
				description: "Custom exit template (project)",
				content: "ignored",
				source: "(project)",
			},
		]);
		const slot = captureAutocompleteProvider(created.mode);

		await created.mode.refreshSlashCommandState(tempDir.path());

		const provider = slot.current;
		expect(provider).toBeDefined();
		const matches = await fetchSlashSuggestions(provider!, "/exit");
		// Builtin `/exit` stays; the colliding template is filtered out so the picker
		// shows a single entry rather than two `exit` rows.
		expect(matches.filter(name => name === "exit")).toHaveLength(1);
	});

	it("does not duplicate templates whose names collide with builtin slash command aliases", async () => {
		const created = createHarness([
			{
				name: "models",
				description: "Custom models template (project)",
				content: "ignored",
				source: "(project)",
			},
		]);
		const slot = captureAutocompleteProvider(created.mode);

		await created.mode.refreshSlashCommandState(tempDir.path());

		const provider = slot.current;
		expect(provider).toBeDefined();
		const matches = await fetchSlashSuggestions(provider!, "/models");
		// Builtin `/model` owns the `/models` alias. The colliding template is filtered
		// out so autocomplete follows the interactive slash-command resolution path.
		expect(matches.filter(name => name === "models")).toHaveLength(1);
	});

	describe("extension autocomplete providers", () => {
		it("stacks extension factories on top of the built-in editor provider", async () => {
			const created = createHarness([]);
			const slot = captureAutocompleteProvider(created.mode);

			// Registration before the first refresh (session_start fires before init's
			// refreshSlashCommandState) must land once the base provider exists.
			created.mode.addAutocompleteProvider(makeWrappingFactory("##fff-first"));
			await created.mode.refreshSlashCommandState(tempDir.path());

			const provider = slot.current;
			expect(provider).toBeDefined();

			// The extension's trigger prefix surfaces its items...
			const extension = await provider!.getSuggestions(["##"], 0, 2);
			expect(extension?.items.map(item => item.value)).toContain("##fff-first");

			// ...while built-in slash completion still flows through the wrapper.
			const slash = await provider!.getSuggestions(["/"], 0, 1);
			expect(slash?.items.map(item => item.value)).toContain("model");

			// Registration after the refresh re-applies immediately, preserving the chain.
			created.mode.addAutocompleteProvider(makeWrappingFactory("##fff-second"));
			const restacked = slot.current;
			expect(restacked).toBeDefined();
			expect(restacked).not.toBe(provider);

			const chained = await restacked!.getSuggestions(["##"], 0, 2);
			const values = chained?.items.map(item => item.value) ?? [];
			expect(values).toContain("##fff-first");
			expect(values).toContain("##fff-second");
		});

		it("skips broken factories without losing core autocomplete or healthy wrappers", async () => {
			const created = createHarness([]);
			const slot = captureAutocompleteProvider(created.mode);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

			created.mode.addAutocompleteProvider(() => {
				throw new Error("boom");
			});
			created.mode.addAutocompleteProvider(() => ({}) as AutocompleteProvider);
			created.mode.addAutocompleteProvider(makeWrappingFactory("##healthy"));
			await created.mode.refreshSlashCommandState(tempDir.path());

			const provider = slot.current;
			expect(provider).toBeDefined();

			const slash = await provider!.getSuggestions(["/"], 0, 1);
			expect(slash?.items.map(item => item.value)).toContain("model");

			const extension = await provider!.getSuggestions(["##"], 0, 2);
			expect(extension?.items.map(item => item.value)).toContain("##healthy");

			expect(warnSpy.mock.calls.some(([message]) => String(message).includes("autocomplete provider factory"))).toBe(
				true,
			);
		});
	});
});
