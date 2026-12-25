/**
 * Issue #2462: prompt templates discovered from `cwd/.omp/prompts/` were never surfaced in the
 * slash-command autocomplete picker; `refreshSlashCommandState` must pass `session.promptTemplates`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { setTerminalSymbolPreset } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { logger } from "@oh-my-pi/pi-utils";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

/** Wrap `current` like a well-behaved extension: add items for `##`, delegate everything else. */
function makeWrappingFactory(tag: string): (current: AutocompleteProvider) => AutocompleteProvider {
	return current => ({
		async getSuggestions(lines, cursorLine, cursorCol) {
			const line = lines[cursorLine] ?? "";
			if (!line.startsWith("##")) return current.getSuggestions(lines, cursorLine, cursorCol);
			const base = await current.getSuggestions(lines, cursorLine, cursorCol);
			return { items: [...(base?.items ?? []), { value: tag, label: tag }], prefix: base?.prefix ?? line };
		},
		applyCompletion: (...args) => current.applyCompletion(...args),
	});
}

function template(name: string): PromptTemplate {
	return { name, description: `${name} (project)`, content: "body", source: "(project)" };
}

async function items(provider: AutocompleteProvider | undefined, query: string) {
	return (await provider!.getSuggestions([query], 0, query.length))?.items ?? [];
}

async function values(provider: AutocompleteProvider | undefined, query: string): Promise<string[]> {
	return (await items(provider, query)).map(item => item.value);
}

describe("InteractiveMode prompt-template autocomplete (#2462)", () => {
	const originalHome = process.env.HOME;
	let h: ModeHarness | undefined;

	afterEach(async () => {
		await h?.dispose();
		h = undefined;
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
	});

	/** A mode whose composer provider lands in `slot`; the temp dir is cwd and home so the capability scan stays off the real home. */
	async function setup(promptTemplates: PromptTemplate[] = []) {
		h = await createModeHarness({
			setup: ({ dir, authStorage }) => {
				process.env.HOME = dir;
				vi.spyOn(os, "homedir").mockReturnValue(dir);
				cfgStartupQuiet.set(Settings.instance, true);
				authStorage.keys.setRuntime("anthropic", "test-key");
			},
			session: () => ({ promptTemplates }),
		});
		const slot: { current: AutocompleteProvider | undefined } = { current: undefined };
		// The mode hands the composer its own provider (with inline hints); the composer's type is narrower.
		vi.spyOn(h.mode.composer, "setAutocomplete").mockImplementation(provider => {
			slot.current = provider as AutocompleteProvider | undefined;
		});
		return { ...h, slot };
	}

	it("lists discovered templates, except those colliding with a builtin command or alias", async () => {
		const { mode, dir, slot } = await setup([template("review"), template("exit"), template("models")]);
		await mode.refreshSlashCommandState(dir);

		expect(await values(slot.current, "/")).toContain("review");
		expect(await values(slot.current, "/rev")).toContain("review");
		// `/exit` is builtin and `/models` an alias of `/model`: one row each.
		expect((await values(slot.current, "/exit")).filter(name => name === "exit")).toHaveLength(1);
		expect((await values(slot.current, "/models")).filter(name => name === "models")).toHaveLength(1);
	});

	it("keeps bundled seppuku selectable without its glyph in ASCII mode", async () => {
		const { mode, dir, slot } = await setup();
		try {
			await setTerminalSymbolPreset("ascii");
			expect(currentTheme().symbols.preset).toBe("ascii");
			await mode.refreshSlashCommandState(dir);

			const query = "/sepp";
			const item = (await items(slot.current, query)).find(candidate => candidate.value === "seppuku");
			expect(item?.icon).toBeUndefined();
			expect(item?.iconName).toBeUndefined();
			expect(slot.current!.applyCompletion([query], 0, query.length, item!, query).lines).toEqual(["/seppuku "]);
		} finally {
			await setTerminalSymbolPreset(undefined);
		}
	});

	it("shows session-backed builtin status descriptions", async () => {
		const { mode, session, dir, slot, model, modelRegistry } = await setup();
		await mode.refreshSlashCommandState(dir);
		const describeSwitch = async () =>
			(await items(slot.current, "/switch")).find(item => item.value === "switch")?.description;
		expect(await describeSwitch()).toBe(`Model: anthropic/${model.id}`);

		await session.setModelTemporary(modelRegistry.find("anthropic", "claude-opus-4-5")!);
		expect(await describeSwitch()).toBe("Model: anthropic/claude-opus-4-5");
	});

	it("normalizes file-command hints before autocomplete renders them", async () => {
		const { mode, dir, slot } = await setup();
		await mode.refreshSlashCommandState(dir, [
			{
				name: "git-sync",
				description: "Sync branches",
				content: "body",
				source: "test",
				argumentHint: "[base\tbranch]\n[next]",
			},
		]);

		const item = (await items(slot.current, "/git-sync")).find(candidate => candidate.value === "git-sync");
		const inlineHint = slot.current!.getInlineHint?.(["/git-sync "], 0, "/git-sync ".length);
		expect(item?.description).toContain("[next] - Sync branches");
		expect(item?.description).not.toMatch(/[\t\r\n]/);
		expect(inlineHint).toContain("[next]");
		expect(inlineHint).not.toMatch(/[\t\r\n]/);
	});

	it("stacks extension factories on the built-in provider, before and after the first refresh", async () => {
		const { mode, dir, slot } = await setup();
		// session_start fires before init's first refresh: the registration lands once the base provider exists.
		mode.addAutocompleteProvider(makeWrappingFactory("##fff-first"));
		await mode.refreshSlashCommandState(dir);
		const provider = slot.current;
		expect(await values(provider, "##")).toContain("##fff-first");
		expect(await values(provider, "/")).toContain("model");

		mode.addAutocompleteProvider(makeWrappingFactory("##fff-second"));
		expect(slot.current).not.toBe(provider);
		expect(await values(slot.current, "##")).toEqual(expect.arrayContaining(["##fff-first", "##fff-second"]));
	});

	it("skips broken factories without losing core autocomplete or healthy wrappers", async () => {
		const { mode, dir, slot } = await setup();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		mode.addAutocompleteProvider(() => {
			throw new Error("boom");
		});
		mode.addAutocompleteProvider(() => ({}) as AutocompleteProvider);
		mode.addAutocompleteProvider(makeWrappingFactory("##healthy"));
		await mode.refreshSlashCommandState(dir);

		expect(await values(slot.current, "/")).toContain("model");
		expect(await values(slot.current, "##")).toContain("##healthy");
		expect(warn.mock.calls.some(([message]) => String(message).includes("autocomplete provider factory"))).toBe(true);
	});
});
