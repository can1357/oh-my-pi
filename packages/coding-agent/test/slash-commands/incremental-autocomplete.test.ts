import { expect, mock, test } from "bun:test";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";

test("narrowing retains hidden skills while approaching the namespace or competing with an alias", async () => {
	const provider = new CombinedAutocompleteProvider(
		[{ name: "tool", aliases: ["job"] }, { name: "skill:find-jobs", iconName: "search" }, { name: "skill:sketch" }],
		process.cwd(),
	);
	const values = (query: string) => provider.trySyncSlashCompletion(query)?.items.map(item => item.value);
	expect(values("/job")).toEqual(["job"]);
	expect(values("/jobs")).toEqual(["skill:find-jobs"]);
	expect(provider.trySyncSlashCompletion("/sk")?.items).toEqual([
		{ value: "skill:", label: "skill:", description: "2 skills", iconName: "search" },
	]);
	expect(values("/ske")).toEqual(["skill:sketch"]);
	expect(values("/skill")).toEqual(["skill:"]);
	expect(values("/skill:")).toEqual(["skill:find-jobs", "skill:sketch"]);
	// A mid-prompt lookup neither inherits nor poisons the submitted candidate set.
	expect(values("/job")).toEqual(["job"]);
	expect((await provider.getSuggestions(["say /sket"], 0, 9))?.items[0]?.value).toBe("skill:sketch");
	expect(values("/jobs")).toEqual(["skill:find-jobs"]);
});

test("growing queries rerank underlying commands, refresh usage and live text, and retain registry-order ties", async () => {
	let reads = 0;
	let usage = 1;
	const provider = new CombinedAutocompleteProvider(
		[
			{ name: "model" },
			{
				name: "other",
				aliases: ["m", "modern"],
				description: "Choose",
				getAutocompleteDescription: () => `Mode: ${++reads}`,
			},
			{ name: "action", description: "Modify settings" },
		],
		process.cwd(),
		{ commandUsage: name => (name === "other" ? usage : 0) },
	);
	expect(provider.trySyncSlashCompletion("/m")?.items.map(item => item.value)).toEqual(["m", "model", "action"]);
	expect(provider.trySyncSlashCompletion("/mo")?.items[0]).toMatchObject({ value: "modern", state: "2" });
	usage = 0;
	expect(await provider.getSuggestions(["  /mod"], 0, 6)).toEqual({
		prefix: "  /mod",
		items: [
			{ value: "model", label: "model" },
			{ value: "modern", label: "modern", description: "Mode: 3", nativeDetail: "Choose", state: "3" },
			{ value: "action", label: "action", description: "Modify settings", descriptionMatch: true },
		],
	});
	expect(provider.trySyncSlashCompletion("/modx")).toBeNull();
	expect(provider.trySyncSlashCompletion("/modxx")).toBeNull();
	expect(provider.trySyncSlashCompletion("/modify")?.items[0]?.value).toBe("action");
	expect(reads).toBe(3);
});

test("mid-prompt alias and skill proposals preserve the draft and insert a canonical bare action", async () => {
	const runInline = mock(() => {});
	const provider = new CombinedAutocompleteProvider(
		[{ name: "ultrafast", aliases: ["quick"], runInline }, { name: "quickstart" }, { name: "skill:quick-review" }],
		process.cwd(),
	);
	const lines = ["Earlier", "  /Qui untouched", "Later"];
	const result = provider.trySyncMidPromptSlashCompletion(lines, 1, 6);
	expect(result).toEqual(await provider.getSuggestions(lines, 1, 6));
	expect(result).toEqual({
		prefix: "/Qui",
		items: [
			{ value: "ultrafast", label: "ultrafast", inlineAction: { accept: "enter", run: runInline } },
			{ value: "skill:quick-review", label: "skill:quick-review" },
		],
	});
	const item = result?.items[0];
	if (!item || !result) throw new Error("Missing action proposal");
	expect(provider.applyCompletion(lines, 1, 6, item, result.prefix)).toEqual({
		lines: ["Earlier", "  /ultrafast untouched", "Later"],
		cursorLine: 1,
		cursorCol: 12,
	});
	expect(runInline).not.toHaveBeenCalled();
	expect(provider.trySyncSlashCompletion("/qui")?.items[0]?.inlineAction).toBeUndefined();
});

test("actions require a whole bare name or alias prefix in prose", async () => {
	const provider = new CombinedAutocompleteProvider(
		[{ name: "debug", description: "diagnostics", runInline: () => {} }, { name: "switch" }],
		process.cwd(),
	);
	for (const [draft, before] of [
		["see /", "see /"],
		["see /diagn", "see /diagn"],
		["see /dbg", "see /dbg"],
		["see /debug arg", "see /debug arg"],
		["see /debug/file", "see /debug/fi"],
		["see /debug/file", "see /debug"],
		["see /debugging", "see /debug"],
		["/switch /deb", "/switch /deb"],
		["  /deb", "  /deb"],
	] as const) {
		expect(provider.trySyncMidPromptSlashCompletion([draft], 0, before.length)).toBeNull();
		const result = await provider.getSuggestions([draft], 0, before.length);
		expect(result?.items.some(item => item.inlineAction) ?? false).toBe(false);
	}
});

test("mid-prompt subcommands use their own provider and span the invocation at the caret", async () => {
	const run = mock(() => {});
	const status = { value: "status", label: "Status", inlineAction: { accept: "pick" as const, run } };
	const getInlineArgumentCompletions = (prefix: string) => ("status".startsWith(prefix) ? [status] : null);
	const provider = new CombinedAutocompleteProvider(
		[{ name: "advisor", aliases: ["adv"], runInline: run, getInlineArgumentCompletions }],
		process.cwd(),
	);
	for (const { lines, line, before, prefix } of [
		{ lines: ["draft /advisor "], line: 0, before: "draft /advisor ", prefix: "/advisor " },
		{ lines: ["draft", " /adv sta suffix"], line: 1, before: " /adv sta", prefix: "/adv sta" },
	]) {
		const expected = { items: [status], prefix };
		expect(provider.trySyncMidPromptSlashCompletion(lines, line, before.length)).toEqual(expected);
		expect(await provider.getSuggestions(lines, line, before.length)).toEqual(expected);
	}
	const draft = "draft /adv";
	const bare = provider.trySyncMidPromptSlashCompletion([draft], 0, draft.length);
	if (!bare?.items[0]) throw new Error("Missing advisor action");
	const applied = provider.applyCompletion([draft], 0, draft.length, bare.items[0], bare.prefix);
	expect(applied).toEqual({ lines: ["draft /advisor "], cursorLine: 0, cursorCol: "draft /advisor ".length });
	expect(provider.trySyncMidPromptSlashCompletion(applied.lines, applied.cursorLine, applied.cursorCol)).toEqual({
		prefix: "/advisor ",
		items: [status],
	});
	const freeform = "draft /advisor disable";
	expect(provider.trySyncMidPromptSlashCompletion([freeform], 0, freeform.length)).toBeNull();
	expect(await provider.getSuggestions([freeform], 0, freeform.length)).toBeNull();
	expect(run).not.toHaveBeenCalled();
});

test("paths, later arguments, token interiors, and submitted commands cannot offer inline subcommands", async () => {
	const getInlineArgumentCompletions = mock(() => [
		{ value: "status", label: "status", inlineAction: { accept: "pick" as const, run: () => {} } },
	]);
	const submitted = { value: "settings", label: "Settings" };
	const provider = new CombinedAutocompleteProvider(
		[
			{ name: "advisor", getInlineArgumentCompletions, getArgumentCompletions: () => [submitted] },
			{ name: "switch" },
		],
		import.meta.dir,
	);
	for (const { lines, before } of [
		{ lines: ["draft /advi sta"], before: "draft /advi sta" },
		{ lines: ["draft /advisor status later"], before: "draft /advisor status later" },
		{ lines: ["draft /advisor status "], before: "draft /advisor status " },
		{ lines: ["draft /advisor status"], before: "draft /advisor sta" },
		{ lines: ["draft /advisor sta/path"], before: "draft /advisor sta" },
		{ lines: ["draft /path/advisor sta"], before: "draft /path/advisor sta" },
		{ lines: ["draft /advisor", "sta"], before: "sta" },
		{ lines: ["/switch /advisor sta"], before: "/switch /advisor sta" },
		{ lines: ["/switch model", "/advisor sta"], before: "/advisor sta" },
	]) {
		const line = lines.length - 1;
		expect(provider.trySyncMidPromptSlashCompletion(lines, line, before.length)).toBeNull();
		expect(await provider.getSuggestions(lines, line, before.length)).toBeNull();
	}
	const leading = "  /advisor sta";
	expect(provider.trySyncMidPromptSlashCompletion(["", leading], 1, leading.length)).toBeNull();
	expect(await provider.getSuggestions(["", leading], 1, leading.length)).toEqual({
		items: [submitted],
		prefix: "sta",
	});
	const path = "draft /advisor ./incremental-auto";
	const files = await provider.getSuggestions([path], 0, path.length);
	expect(files?.items.map(item => item.value)).toContain("./incremental-autocomplete.test.ts");
	expect(getInlineArgumentCompletions).not.toHaveBeenCalled();
});

test("usage breaks skill match ties at the start of the prompt and after /queue", async () => {
	const frequent = "skill:pr-reviewer-loop";
	const unused = "skill:litellm-upgrade-pr-reviewer";
	const provider = new CombinedAutocompleteProvider([{ name: unused }, { name: frequent }], process.cwd(), {
		commandUsage: name => (name === frequent ? 68 : 0),
	});

	expect(provider.trySyncSlashCompletion("/pr-review")?.items.map(item => item.value)).toEqual([frequent, unused]);
	const draft = "/queue /pr-review";
	const midPrompt = await provider.getSuggestions([draft], 0, draft.length);
	expect(midPrompt?.items.map(item => item.value)).toEqual([frequent, unused]);
});
