import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { createRoot, effect, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import type { TspItemProps } from "@oh-my-pi/pi-wire";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { SlashCommand } from "../../../src/autocomplete/autocomplete";
import { createModelMentionSource } from "../../../src/autocomplete/model-mention";
import { PromptActionAutocompleteProvider } from "../../../src/autocomplete/prompt-actions";
import { getDocFilenames } from "../../../src/internal-urls/docs-index";
import { createModelBrowserSource } from "../../../src/modes/model-browser-source";
import { Settings } from "../../../src/config/settings";
import { buildArgumentCompletions } from "../../../src/slash-commands/builtin-completions";
import { BUILTIN_SLASH_COMMANDS } from "../../../src/slash-commands/builtin-registry";
import { Composer, inCompletionContext } from "../../../src/ui/composer";
import { extractFileMentions } from "../../../src/utils/file-mentions";
import { getTestModel } from "../../helpers/model-fixtures";
import { typeKeys as type } from "../../helpers/tcodingagen30-composer";
import { key, sendKey, sendPaste, settle } from "./harness";

const prompt = (commands: SlashCommand[] = []) => new PromptActionAutocompleteProvider(commands, process.cwd(), []);
const popup = (composer: Composer) => composer.node.children().find(child => child.kind === "overlay")!;
const popupItems = (composer: Composer) => popup(composer).children()[0]!.children()[0]!.children();
const popupRows = (composer: Composer, width: number) =>
	plainRows(paintNode(corpusEnvironment("dark"), popup(composer), width).rows);
const listArgs = buildArgumentCompletions([{ name: "list", description: "Available targets" }]);

/** Keys the actual popup offers; no acceptance or keyboard routing in the assertion. */
function offers(node: UiNode, value: string): boolean {
	return node.kind === "item" ? node.key() === value : node.children().some(child => offers(child, value));
}

/** Wait for reactive publication, not a fixed delay for the filesystem or a number of render turns. */
function offered(composer: Composer, value: string): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const stop = createRoot(dispose => {
		effect(() => {
			if (offers(composer.node, value)) ready.resolve();
		});
		return dispose;
	});
	return ready.promise.finally(stop);
}

describe("composer completion sources", () => {
	test("renders slash icons once, aligns mixed glyph widths and accepts the undecorated command", async () => {
		const composer = new Composer({
			autocomplete: prompt([
				{ name: "usage", icon: "◴", iconName: "gauge", description: "Limits" },
				{ name: "upload", icon: "\x1b[32m箱\x1b[0m", description: "Send" },
				{ name: "undo", description: "Revert" },
				{ name: "unmute", iconName: "volume", description: "Enable" },
			]),
		});
		type(composer, "/u");
		await offered(composer, "usage");
		expect(
			popupItems(composer).map(item => {
				const { icon, label } = item.props() as TspItemProps;
				return [item.key(), icon, label];
			}),
		).toEqual([
			["usage", "gauge", [{ s: "mark", t: "u" }, { t: "sage" }]],
			["upload", undefined, [{ s: "muted", t: "箱 " }, { s: "mark", t: "u" }, { t: "pload" }]],
			["undo", undefined, [{ s: "mark", t: "u" }, { t: "ndo" }]],
			["unmute", "volume", [{ s: "mark", t: "u" }, { t: "nmute" }]],
		]);
		expect(popupRows(composer, 60)).toEqual([
			"❯ ◴  usage       Limits",
			"  箱 upload      Send",
			"     undo        Revert",
			"     unmute      Enable",
		]);
		expect(popupRows(composer, 10)).toEqual(["❯ ◴  usa", "  箱 upl", "     und", "     unm"]);
		type(composer, "\x1b[B", "\t");
		expect(composer.text()).toBe("/upload ");
	});

	test("sends Tern a live `Label: state` description as detail and value, keeping the terminal row", async () => {
		const composer = new Composer({
			autocomplete: prompt([
				{ name: "model", description: "Switch model", getAutocompleteDescription: () => "Model: parity/alpha" },
				{ name: "mode", description: "Pick a mode" },
			]),
		});
		type(composer, "/mode");
		await offered(composer, "model");
		expect(
			popupItems(composer).map(item => {
				const { label, detail, value } = item.props() as TspItemProps;
				return [item.key(), label, detail, value];
			}),
		).toEqual([
			// The whole label typed: one marked span, no empty tail.
			["mode", [{ s: "mark", t: "mode" }], [{ s: "muted", t: "Pick a mode" }], undefined],
			[
				"model",
				[{ s: "mark", t: "mode" }, { t: "l" }],
				[{ s: "muted", t: "Switch model" }],
				[{ s: "muted", t: "parity/alpha" }],
			],
		]);
		expect(popupRows(composer, 60)).toEqual(["❯ mode        Pick a mode", "  model       Model: parity/alpha"]);
	});

	test("sends an emoji proposal's label with one space after its glyph", async () => {
		const composer = new Composer({ autocomplete: prompt() });
		type(composer, ":rock");
		await offered(composer, "🚀");
		const label = (
			popupItems(composer)
				.find(item => item.key() === "🚀")!
				.props() as TspItemProps
		).label;
		expect(typeof label === "string" ? label : label?.map(span => span.t).join("")).toBe("🚀 :rocket:");
	});

	test("offers command arguments at the start of the draft and inserts skill tokens after prose", async () => {
		const composer = new Composer();
		// The welcome frame already accepts input before interactive mode binds its provider.
		sendPaste(composer.node, composer.field, " \n  /s");
		type(composer, "w");
		expect(composer.completing()).toBe(false);
		composer.setAutocomplete(
			prompt([
				{ name: "switch", getArgumentCompletions: listArgs },
				{ name: "skill:security-review", description: "Review a change" },
			]),
		);
		expect(offers(composer.node, "switch")).toBe(true);
		type(composer, "itch ");
		await offered(composer, "list ");
		type(composer, "lx");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, "\x7f");
		await offered(composer, "list ");
		composer.setText("review this\n");
		type(composer, "/sec");
		await offered(composer, "skill:security-review");
		expect(offers(composer.node, "switch")).toBe(false);
		type(composer, "\r");
		expect(composer.text()).toBe("review this\n/skill:security-review ");
	});

	test("Enter on /ultrafas runs the toggle immediately without sending the draft or disturbing its caret and attachment", () => {
		const edits: string[] = [];
		const sent: string[] = [];
		const composer = new Composer({ onSubmit: text => sent.push(text) });
		composer.setAutocomplete(prompt([{ name: "ultrafast", runInline: () => edits.push(composer.text()) }]));
		const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
		composer.setRichText(["review ", { type: "image", n: 1 }, "\nkeep  this"], [image]);
		const draft = composer.text();
		const caret = draft.indexOf(" this");
		composer.setCursor(caret);
		type(composer, "/ultrafas", "\r");
		expect(edits).toEqual([draft]);
		expect(composer.cursor()).toBe(caret);
		expect(composer.pendingImages).toEqual([image]);
		expect(composer.richText()).toEqual(["review ", { type: "image", n: 1 }, "\nkeep  this"]);
		expect(sent).toEqual([]);
	});

	test("Tab spells out a bare inline command; arguments with no action row stay in the prompt", () => {
		const sent: string[] = [];
		let runs = 0;
		const composer = new Composer({
			autocomplete: prompt([{ name: "ultrafast", runInline: () => runs++ }]),
			onSubmit: text => sent.push(text),
		});
		type(composer, "draft /ultrafas", "\t");
		expect([composer.text(), runs]).toEqual(["draft /ultrafast", 0]);
		type(composer, "\r");
		expect([composer.text(), runs]).toEqual(["draft ", 1]);
		type(composer, "/ultrafast later", "\r");
		expect(sent).toEqual(["draft /ultrafast later"]);
		expect(runs).toBe(1);
	});

	test.each(["Enter", "Tab", "click"])(
		"%s runs the selected inline subcommand, not the bare toggle or the draft",
		pick => {
			const ran: string[] = [];
			const sent: string[] = [];
			const composer = new Composer({
				text: "review\nkeep  this",
				autocomplete: prompt([
					{
						name: "advisor",
						runInline: () => ran.push("toggle"),
						getInlineArgumentCompletions: prefix =>
							["on", "off", "status"]
								.filter(arg => arg.startsWith(prefix))
								.map(arg => ({
									value: arg,
									label: arg,
									inlineAction: { accept: "pick", run: () => ran.push(arg) },
								})),
					},
				]),
				onSubmit: text => sent.push(text),
			});
			const caret = composer.text().indexOf(" this");
			composer.setCursor(caret);
			type(composer, "/adv", "\t");
			expect(offers(composer.node, "status")).toBe(true);
			if (pick === "Enter") type(composer, "sta");
			else if (pick === "Tab") type(composer, "\x1b[B", "\x1b[B");
			expect(ran).toEqual([]);
			if (pick === "click") {
				const list = popup(composer).children()[0]!.children()[0]!;
				bubbleEvent(pathTo([composer.node], list), { type: "select", key: "list", item: "status" });
			} else type(composer, pick === "Enter" ? "\r" : "\t");
			expect(ran).toEqual(["status"]);
			expect(sent).toEqual([]);
			expect([composer.text(), composer.cursor()]).toEqual(["review\nkeep  this", caret]);
		},
	);

	test("dispatches emoji, hash actions, GitHub references and internal URLs from the live token", async () => {
		const composer = new Composer();
		const clear = {
			id: "clear",
			label: "Clear draft",
			keywords: ["clear"],
			description: "Remove the prompt",
			execute: () => composer.clearDraft(),
		};
		composer.setAutocomplete(new PromptActionAutocompleteProvider([], process.cwd(), [clear]));
		type(composer, "ok (:joy");
		await offered(composer, "😂");
		type(composer, ":");
		expect(composer.text()).toBe("ok (😂");
		expect(composer.completing()).toBe(false);
		type(composer, "this#cle");
		await offered(composer, "Clear draft");
		type(composer, " issue #24");
		await offered(composer, "issue://24");
		expect(offers(composer.node, "pr://24")).toBe(false);
		const doc = getDocFilenames()[0]!;
		type(composer, ` (omp:/${doc}`);
		await offered(composer, `omp://${doc}`);
	});

	test("respects the live emoji preference for suggestions and inline expansion", async () => {
		let enabled = false;
		const provider = new PromptActionAutocompleteProvider(
			[],
			process.cwd(),
			[],
			undefined,
			undefined,
			undefined,
			() => enabled,
		);
		const composer = new Composer({ autocomplete: provider });
		type(composer, ":joy");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, ":");
		expect(composer.text()).toBe(":joy:");
		enabled = true;
		type(composer, " :joy");
		await offered(composer, "😂");
		type(composer, ":");
		expect(composer.text()).toBe(":joy: 😂");
	});

	test("narrows @ files immediately, handles quoted paths and lists bare relative files only on Tab", async () => {
		using dir = TempDir.createSync("omp-composer-files-");
		await Promise.all(
			["alpha.txt", "beta.txt", "two words.txt"].map(name => Bun.write(path.join(dir.path(), name), "")),
		);
		const composer = new Composer({ autocomplete: new PromptActionAutocompleteProvider([], dir.path(), []) });
		type(composer, "read @");
		await offered(composer, "@beta.txt");
		type(composer, "alp");
		expect(offers(composer.node, "@alpha.txt")).toBe(true);
		expect(offers(composer.node, "@beta.txt")).toBe(false);
		for (const [draft, offer] of [
			['path=@"two w', '@"two words.txt"'],
			["use ./alp", "./alpha.txt"],
		]) {
			composer.clearDraft({ recall: false });
			type(composer, draft!);
			await offered(composer, offer!);
		}
		composer.clearDraft({ recall: false });
		type(composer, "use bet");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, "\t");
		await offered(composer, "beta.txt");
	});

	test("picking a file with punctuation before @ keeps its whole path when sent", async () => {
		using dir = TempDir.createSync("omp-composer-files-");
		const name = "logo(1)@2x.txt";
		await Bun.write(path.join(dir.path(), name), "retina");
		const composer = new Composer({ autocomplete: new PromptActionAutocompleteProvider([], dir.path(), []) });
		type(composer, "read @logo");
		await offered(composer, `@"${name}"`);
		type(composer, "\t");
		expect(extractFileMentions(composer.text())).toEqual([name]);
	});

	test("picking a folder whose name starts with @ keeps the @ when sent", async () => {
		using dir = TempDir.createSync("omp-composer-files-");
		await fs.mkdir(path.join(dir.path(), "@types"));
		const composer = new Composer({ autocomplete: new PromptActionAutocompleteProvider([], dir.path(), []) });
		type(composer, "read @@typ");
		await offered(composer, "@@types/");
		type(composer, "\t");
		expect(extractFileMentions(composer.text())).toEqual(["@types/"]);
	});

	test("keeps /prewalk restart model roles out of file completion without changing ordinary @ prompts", async () => {
		using dir = TempDir.createSync("omp-prewalk-completion-");
		await fs.mkdir(path.join(dir.path(), ".claude/plans"), { recursive: true });
		await Bun.write(path.join(dir.path(), "default.md"), "");
		const provider = new PromptActionAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], dir.path(), []);
		for (const draft of ["/prewalk restart @plan", "/prewalk restart @plan @default"]) {
			expect(await provider.getSuggestions([draft], 0, draft.length)).toBeNull();
			expect(await provider.getForceFileSuggestions([draft], 0, draft.length)).toBeNull();
		}

		const composer = new Composer({ autocomplete: provider });
		type(composer, "see @plan");
		await offered(composer, "@.claude/plans/");
		type(composer, "\t");
		expect(composer.text()).toBe("see @.claude/plans/");
	});

	test("refreshes model mentions when discovery supplies the first match and narrows effort rows synchronously", async () => {
		const model = getTestModel("anthropic", candidate => getSupportedEfforts(candidate).length > 0);
		const selector = `${model.provider}/${model.id}`;
		const discovery = Promise.withResolvers<void>();
		let discovered = false;
		const candidates = createModelMentionSource({
			source: createModelBrowserSource(Settings.isolated()),
			registry: {
				getAll: () => [model],
				getAvailable: () => (discovered ? [model] : []),
				getError: () => undefined,
				retryUnavailableDiscovery: () => (discovered ? undefined : discovery.promise),
			},
			scopedModels: () => [],
		});
		const provider = new PromptActionAutocompleteProvider([], process.cwd(), [], undefined, undefined, candidates);
		const composer = new Composer({ autocomplete: provider });
		type(composer, "compare ^");
		expect(composer.completing()).toBe(false);
		discovered = true;
		discovery.resolve();
		await offered(composer, selector);
		const effort = getSupportedEfforts(model)[0]!;
		type(composer, `${selector}:${effort}`);
		expect(offers(composer.node, `${selector}:${effort}`)).toBe(true);
		type(composer, " ");
		expect(composer.completing()).toBe(false);
	});

	test("coalesces consecutive edits, publishes partial proposals and discards retired results", async () => {
		const provider = prompt();
		const queries: string[] = [];
		const release = Promise.withResolvers<void>();
		const composer = new Composer({
			autocomplete: {
				async getSuggestions(lines, line, col, signal, onPartial) {
					const query = lines[line]!.slice(0, col);
					queries.push(query);
					const result = await provider.getSuggestions(lines, line, col, signal);
					if (query !== ":jo" || !result) return result;
					onPartial?.({ ...result, items: result.items.slice(0, 1) });
					await release.promise;
					// An extension might not observe abort until its work finishes.
					onPartial?.(result);
					return result;
				},
				applyCompletion: provider.applyCompletion.bind(provider),
			},
		});
		type(composer, ":jo");
		const forJo = await provider.getSuggestions([":jo"], 0, 3);
		await offered(composer, forJo!.items[0]!.value);
		expect(queries).toEqual([":jo"]);
		type(composer, " ");
		release.resolve();
		await settle();
		expect(composer.completing()).toBe(false);
		expect(queries).toEqual([":jo"]);
	});

	test.each(["navigate", "clear"])("does not resurrect pending argument rows after %s", async leave => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const composer = new Composer({
			autocomplete: prompt([
				{
					name: "switch",
					async getArgumentCompletions(prefix) {
						started.resolve();
						await release.promise;
						return listArgs(prefix);
					},
				},
			]),
		});
		type(composer, "/switch l");
		await started.promise;
		if (leave === "clear") composer.clearDraft({ recall: false });
		else sendKey(composer.node, composer.field, key("\x1b[D"));
		release.resolve();
		await settle();
		expect(composer.completing()).toBe(false);
	});

	test.each([
		"",
		"plain",
		"two words",
		":",
		"note:joy",
		"x@y",
		"math^two",
		"x/y",
		"@one ",
		"#one two",
		"skill:",
		'said "hello there',
	])("does not probe completion sources on %p (empty text, finished tokens, unrelated prose)", before => {
		expect(inCompletionContext(before, [before], 0)).toBe(false);
	});
});
