import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	ProviderSessionState,
	SimpleStreamOptions,
	Tool,
	ToolCall,
} from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, magicEditSchema } from "@oh-my-pi/pi-coding-agent/edit";
import { applyDescribedChange, parseMagicInput } from "@oh-my-pi/pi-coding-agent/edit/magic";
import { applyReplace, readBufferLines } from "@oh-my-pi/pi-coding-agent/edit/magic-tools";
import { fileViews } from "@oh-my-pi/pi-coding-agent/edit/magic-view";
import type { ModelUsageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { initWorktreeFixture } from "./helpers/git-worktree";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

const SOURCE = [
	"function total(items: number[]) {",
	"\tlet sum = 0;",
	"\tfor (const item of items) {",
	"\t\tsum += item;",
	"\t}",
	"\tconsole.log(sum);",
	"\treturn sum;",
	"}",
	"",
].join("\n");

/** `count` eight-line functions `step0`…; `stepN` opens on line `8 * N + 1`. */
function longSource(count: number): string {
	return Array.from({ length: count }, (_, n) =>
		[
			`export function step${n}(input: number): number {`,
			"\tconst doubled = input * 2;",
			`\tif (doubled > ${n}) {`,
			`\t\treturn doubled - ${n};`,
			"\t}",
			"\treturn doubled;",
			"}",
			"",
			"",
		].join("\n"),
	).join("");
}

function makeSession(cwd: string, settings: Settings, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
		settings,
		...extra,
	} as unknown as ToolSession;
}

type Call = { name: string; arguments: Record<string, unknown> };
let callSeq = 0;

const replace = (old_string: string, new_string: string, extra: Record<string, unknown> = {}): Call => ({
	name: "replace",
	arguments: { old_string, new_string, ...extra },
});

function toolMsg(calls: Call[]): AssistantMessage {
	const content = calls.map(call => ({ type: "toolCall", id: `tc_${++callSeq}`, ...call }) satisfies ToolCall);
	return { ...createAssistantMessage(""), content, stopReason: "toolUse" };
}

function textMsg(text: string): AssistantMessage {
	return { ...createAssistantMessage(text), stopReason: "stop" };
}

const DONE = textMsg("DONE");
const textOf = (content: Message["content"]) =>
	typeof content === "string" ? content : content.map(block => (block.type === "text" ? block.text : "")).join("");
const results = (messages: Message[]) =>
	messages
		.filter(message => message.role === "toolResult")
		.map(message => ({ name: message.toolName, error: message.isError, text: textOf(message.content) }));
const lastText = (messages: Message[]) => textOf(messages.at(-1)!.content);
const fenced = (lang: string, body: string) => `\`\`\`${lang}\n${body}\n\`\`\``;

const tempDirs: TempDir[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

/** Drive the change through the real `replace` engine against a file on disk, with scripted assistant turns. */
async function run(turns: AssistantMessage[], content = SOURCE, change = "described change", textToolCalls = true) {
	const tempDir = TempDir.createSync("omp-magic-edit-");
	tempDirs.push(tempDir);
	const file = path.join(tempDir.path(), "sample.ts");
	await Bun.write(file, content);
	const editor = new EditTool(makeSession(tempDir.path(), Settings.isolated({})), "replace");
	const transcripts: Message[][] = [];
	const outcome = applyDescribedChange({
		path: "sample.ts",
		change,
		content,
		textToolCalls,
		complete: async messages => {
			transcripts.push([...messages]);
			const next = turns.shift();
			if (next === undefined) throw new Error("the model was asked for more turns than scripted");
			return next;
		},
		apply: edits => editor.execute("call", { path: "sample.ts", edits }),
	});
	return { outcome, transcripts, read: () => Bun.file(file).text() };
}

/** {@link run}, awaiting a successful outcome. */
async function applied(turns: AssistantMessage[], content = SOURCE, change = "described change") {
	const result = await run(turns, content, change);
	await result.outcome;
	return result;
}

describe("fileViews", () => {
	const long = longSource(50);
	const markers = (text: string) => text.split("\n").filter(line => line.startsWith("⋮"));
	const partial = (content: string, change: string, limit?: number) =>
		fileViews(content, change, limit).map(view => view.partial);

	it("shows a long file as plain-numbered named blocks with context, head and tail, then whole", () => {
		const [excerpt, whole] = fileViews(
			long,
			"In `step30()`, replace `return doubled - 30;` with `return doubled + 30;`.",
		);
		expect(excerpt).toMatchObject({ partial: true, totalLines: 400 });
		expect(markers(excerpt.text)).toEqual(["⋮ lines 13-228 not shown", "⋮ lines 260-388 not shown"]);
		expect(excerpt.text).toContain(
			"241│export function step30(input: number): number {\n242│\tconst doubled = input * 2;",
		);
		expect(excerpt.text.startsWith("1│export function step0(")).toBe(true);
		expect(excerpt.text.endsWith("400│")).toBe(true);
		expect(whole).toEqual({
			partial: false,
			totalLines: 400,
			text: expect.stringContaining("\n100│\t\treturn doubled - 12;\n"),
		});
	});

	it("locates qualified method names, ln references, and repeating lines, and merges tiny gaps", () => {
		const lines = Array.from({ length: 260 }, (_, i) => `\tlet v${i} = ${i};`);
		lines[0] = "impl Line {";
		lines[120] = "\tfn blank() {";
		lines[121] = "\t\treturn 0;";
		lines[122] = "\t}";
		lines[259] = "}";
		const [excerpt] = fileViews(lines.join("\n"), "In `Line::blank`, ln 150, and ln 180, update body.");
		expect(excerpt.partial).toBe(true);
		for (const line of ["121│\tfn blank() {", "\n150│", "\n165│", "\n180│"]) expect(excerpt.text).toContain(line);
		const gaps = markers(excerpt.text);
		expect(gaps).toHaveLength(2);
		for (const gap of gaps) {
			const match = /lines (\d+)-(\d+) not shown/.exec(gap);
			if (match) expect(Number(match[2]) - Number(match[1]) + 1).toBeGreaterThan(8);
		}

		// `const doubled = input * 2;` is in all fifty functions; co-location keeps only step30's copy.
		const [repeated] = fileViews(
			long,
			"In `step30()`, change `const doubled = input * 2;` to `const doubled = input * 3;`.",
		);
		expect(repeated.text).toContain("\n242│\tconst doubled = input * 2;\n");
		expect(repeated.text).not.toContain("\n202│");
		expect(markers(repeated.text)).toHaveLength(2);
	});

	it("shows whole files when short or mostly named, and falls back to head+tail when an unnamed file exceeds the limit", () => {
		expect(partial(SOURCE, "In `total`, delete `console.log(sum);`.")).toEqual([false]);
		expect(partial(long, "Tidy up the error handling.")).toEqual([false]);
		const many = Array.from({ length: 25 }, (_, n) => `\`step${2 * n}(\``).join(", ");
		expect(partial(long, `Add a comment above each of ${many}.`)).toEqual([false]);
		expect(partial(long, "In `step30()`, return `doubled + 30`.", 4000)).toEqual([true]);
		// Unnamed file too long for `limit` gets a compact head+tail preview so the model can search/read.
		const [fallback] = fileViews(long, "Tidy up the error handling.", 4000);
		expect(fallback.partial).toBe(true);
		expect(fallback.text).toContain("⋮ Open more of the file");
		expect(fallback.text).not.toContain("step30(");
	});
});

describe("magic-tools", () => {
	const error = (match: string | RegExp) => ({
		error: typeof match === "string" ? expect.stringContaining(match) : expect.stringMatching(match),
	});

	it("refuses ambiguous anchors unless replace_all is explicit and treats replacement text literally", () => {
		const args = { old_string: "sum", new_string: "$&" };
		expect(applyReplace(SOURCE, args)).toEqual(error("matches more than once"));
		expect(applyReplace(SOURCE, { ...args, replace_all: true })).toMatchObject({
			content: SOURCE.replaceAll("sum", () => "$&"),
		});
	});

	it("points out the copied gutter and shows the exact draft lines without staging a guess", () => {
		const source = "header\n\tstart();\n    first();\n\tsecond();\nend();\ncleanup();\ntrailer\n";
		const args = {
			old_string: "2│\tstart();\n\t    first();\n\tsecond();\n5\tend();\n│cleanup();",
			new_string: "logged();",
		};
		const result = applyReplace(source, args);
		expect(result).toEqual(error("2│\tstart();\n3│    first();\n4│\tsecond();\n5│end();\n6│cleanup();"));
		expect("error" in result && result.error).toContain("gutter was copied");
		expect(applyReplace(source + source, args)).toEqual(error("Search for a short fragment"));
	});

	it("offers the exact numbered lines only for unique whitespace-drift matches", () => {
		const source = "start();\n\tconst count = 1;\n\treturn count + 2;\nend();\n";
		const args = { old_string: "    const count=1;\n    return count+2;", new_string: "return 0;" };
		expect(applyReplace(source, args)).toEqual(
			error(/Whitespace differs[\s\S]*2│\tconst count = 1;\n3│\treturn count \+ 2;/),
		);
		expect(applyReplace(source + source, args)).toEqual(error("Search for a short fragment"));
	});

	it.each<[string, string, Record<string, unknown>, string | RegExp]>([
		[
			"points to an already-present replacement when the old text is gone",
			"header\nreturn ready;\n",
			{ old_string: "return pending;", new_string: "return ready;" },
			/new_string is already present on line 2.*already applied/,
		],
		[
			"refuses replace_all on whitespace-only anchors",
			"start\n\t \nend",
			{ old_string: "\t \n", new_string: "", replace_all: true },
			"whitespace-only old_string",
		],
		[
			"tells the model to send an explicit empty replacement when deleting",
			"delete this",
			{ old_string: "delete this" },
			/new_string is required.*pass "" to delete/,
		],
	])("%s", (_name, source, args, match) => {
		expect(applyReplace(source, args)).toEqual(error(match));
	});

	it("shows post-edit line numbers, replacement text, and two surrounding lines", () => {
		const source = "far before\nbefore one\nbefore two\nold\nafter one\nafter two\nfar after";
		expect(applyReplace(source, { old_string: "old", new_string: "new one\nnew two" })).toMatchObject({
			content: source.replace("old", "new one\nnew two"),
			message: expect.stringMatching(
				/\n2│before one\n3│before two\n4│new one\n5│new two\n6│after one\n7│after two$/,
			),
		});
	});

	it("keeps an edit visible on a wide line without echoing the entire line", () => {
		const result = applyReplace(`${"x".repeat(10_000)}old${"y".repeat(10_000)}`, {
			old_string: "old",
			new_string: "updated",
		});
		const message = "message" in result ? result.message : "";
		expect(message).toMatch(/1│…x+updatedy+…/);
		expect(message.length).toBeLessThan(2_000);
	});

	it("counts all matches and caps the list of original affected lines", () => {
		const source = "old old\n".repeat(60);
		expect(applyReplace(source, { old_string: "old", new_string: "new\ntext", replace_all: true })).toMatchObject({
			content: source.replaceAll("old", "new\ntext"),
			message: expect.stringMatching(/Replaced 120 matches \(original lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, …\)/),
		});
	});

	it("bounds read output and tells the model how to resume after an oversized line", () => {
		const source = "x".repeat(20_000) + "\nlet next = 1;\n";
		const result = readBufferLines(source, { start_line: 1, end_line: 2 });
		expect(result).toEqual({ text: expect.stringContaining("starting at line 2") });
		expect("text" in result && result.text.length < 8_100).toBe(true);
		expect(readBufferLines(source, { start_line: 2, end_line: 2 })).toEqual({
			text: expect.stringContaining("2│let next = 1;"),
		});
	});
});

describe("applyDescribedChange", () => {
	it("runs tool calls a model writes as fenced JSON instead of native calls", async () => {
		const json = (lang: string, value: unknown) => fenced(lang, JSON.stringify(value, null, 2));
		const { transcripts, read } = await applied([
			// Gemma 3's spellings: arguments beside `function`, with `null` for an omitted option, and a nested `function` object.
			textMsg(
				json("tool_code", [
					{ function: "replace", old_string: "\tconsole.log(sum);\n", new_string: "", replace_all: null },
					{ function: { name: "search", parameters: { query: "return sum" } } },
				]),
			),
			// The tool name as the only key; a JSON block naming no apply tool is not a call.
			textMsg(
				`${json("json", { replace: { old_string: "items: number[]", new_string: "items: readonly number[]" } })}\n${json("json", { name: "write", arguments: {} })}`,
			),
			DONE,
		]);
		expect(results(transcripts[1]).map(r => r.error)).toEqual([false, false]);
		expect(results(transcripts[2]).map(r => r.error)).toEqual([false, false, false]);
		expect(await read()).toBe(
			SOURCE.replace("\tconsole.log(sum);\n", "").replace("items: number[]", "items: readonly number[]"),
		);
	});

	it("applies multiple replace tool calls across turns while preserving prior edits after a miss", async () => {
		const { transcripts, read } = await applied([
			toolMsg([replace("\tconsole.log(sum);\n", ""), replace("\treturn sum_wrong;", "\treturn sum + 1;")]),
			// A premature DONE cannot write a draft with a failed replacement.
			DONE,
			toolMsg([{ name: "read", arguments: { start_line: 5, end_line: 7 } }]),
			// The model fixes only the failed replace; the deletion stayed in the draft.
			toolMsg([replace("\treturn sum;", "\treturn sum + 1;")]),
			DONE,
		]);
		expect(results(transcripts[1])).toMatchObject([
			{ error: false },
			{ error: true, text: expect.stringContaining("old_string not found") },
		]);
		expect(lastText(transcripts[2])).toContain("replacement failed");
		expect(lastText(transcripts[3])).toContain("6│\treturn sum;");
		expect(await read()).toBe(SOURCE.replace("\tconsole.log(sum);\n", "").replace("return sum;", "return sum + 1;"));
	});

	it("inspects omitted regions of a long file via search and read, then edits them", async () => {
		const long = longSource(50);
		const { transcripts, read } = await applied(
			[
				toolMsg([{ name: "search", arguments: { query: "step10(" } }]),
				toolMsg([{ name: "read", arguments: { start_line: 81, end_line: 88 } }]),
				toolMsg([replace("return doubled - 10;", "return doubled + 10;")]),
				DONE,
			],
			long,
			"In `step30()`, check how the earlier helpers work, and make the tenth helper add its threshold.",
		);
		expect(transcripts).toHaveLength(4);
		expect(textOf(transcripts[0][0].content)).not.toContain("export function step10(");
		expect(lastText(transcripts[1])).toContain("81│export function step10(");
		expect(lastText(transcripts[2])).toContain("84│\t\treturn doubled - 10;");
		expect(await read()).toBe(long.replace("return doubled - 10;", "return doubled + 10;"));
	});

	it("catches syntax errors before writing, pinpoints the breaking replace with live lines, and commits after repair", async () => {
		const { transcripts, read } = await applied([
			// Edit #1 is valid; Edit #2 leaves an unclosed brace.
			toolMsg([replace("let sum = 0;", "let sum = 1;"), replace("\t}\n\tconsole.log(sum);", "\tconsole.log(sum);")]),
			DONE,
			toolMsg([replace("\t\tsum += item;\n\tconsole.log(sum);", "\t\tsum += item;\n\t}\n\tconsole.log(sum);")]),
			DONE,
		]);
		expect(transcripts).toHaveLength(4);
		const feedback = lastText(transcripts[2]);
		for (const part of ["no longer parses", "replace #2", "4│\t\tsum += item;"]) expect(feedback).toContain(part);
		// Edit #1 survived the syntax recovery without being re-emitted.
		expect(await read()).toBe(SOURCE.replace("let sum = 0;", "let sum = 1;"));
	});

	it("stops at a whole-file CANNOT refusal, and widens afresh when declined on an uninspected excerpt", async () => {
		const whole = await run([textMsg("CANNOT: `drain` is not in this file")]);
		expect(String(await rejectionOf(whole.outcome))).toContain("`drain` is not in this file");
		expect(whole.transcripts).toHaveLength(1);
		expect(await whole.read()).toBe(SOURCE);

		const excerpt = await applied(
			[
				textMsg("CANNOT: target is omitted"),
				toolMsg([replace("return doubled - 30;", "return doubled + 30;")]),
				DONE,
			],
			longSource(50),
			"In `step30()`, replace `return doubled - 30;` with `return doubled + 30;`.",
		);
		expect(excerpt.transcripts).toHaveLength(3);
		expect(textOf(excerpt.transcripts[0][0].content)).toContain("⋮");
		expect(textOf(excerpt.transcripts[1][0].content)).not.toContain("⋮");
		expect(await excerpt.read()).toContain("return doubled + 30;");
	});

	it.each([
		[
			"nudges once when the model replies with prose instead of calling a tool",
			textMsg("I will update line 7 to return sum + 1."),
			"Apply the requested changes",
		],
		[
			"recovers once from a length-truncated turn by asking for smaller replace calls",
			{ ...toolMsg([replace("let sum = 0;", "let sum = 99;")]), stopReason: "length" as const },
			"output limit",
		],
	])("%s, and recovers", async (_name, first, feedback) => {
		const { transcripts, read } = await applied([first, toolMsg([replace("return sum;", "return sum + 1;")]), DONE]);
		expect(transcripts).toHaveLength(3);
		expect(lastText(transcripts[1])).toContain(feedback);
		expect(await read()).toBe(SOURCE.replace("return sum;", "return sum + 1;"));
	});
});

const APPLY_MODEL = {
	id: "apply-model",
	name: "Apply Model",
	api: "openai-responses",
	provider: "llama.cpp",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 4096,
} as Model<Api>;

describe("parseMagicInput", () => {
	it("splits `# path` sections, merges sections naming the same file, and keeps a fenced `# ` line as change text", () => {
		expect(
			parseMagicInput(
				"# a.ts\n- Rename x to y.\n\n# b.sh\n- Add after line 2:\n```sh\n# starts the job\nstart\n```\n# a.ts\n- Then drop the import.\n",
			),
		).toEqual([
			{ path: "a.ts", change: "- Rename x to y.\n\n- Then drop the import." },
			{ path: "b.sh", change: "- Add after line 2:\n```sh\n# starts the job\nstart\n```" },
		]);
	});

	it("rejects text before the first header and a section without changes", () => {
		expect(() => parseMagicInput("- Rename x to y.\n# a.ts\n- ok")).toThrow("# path");
		expect(() => parseMagicInput("# a.ts\n# b.ts\n- Delete line 3.")).toThrow("a.ts");
	});
});

describe("edit tool in magic mode", () => {
	/** A temp dir holding `files`, removed after the test. */
	async function dirWith(files: Record<string, string>): Promise<string> {
		const tempDir = TempDir.createSync("omp-magic-edit-tool-");
		tempDirs.push(tempDir);
		for (const name in files) await Bun.write(path.join(tempDir.path(), name), files[name]);
		return tempDir.path();
	}

	/** A session in `magic` mode whose apply model answers each completion turn through `respond`. */
	function magicTool(
		cwd: string,
		respond: (messages: Message[], model: Model<Api>, options?: SimpleStreamOptions) => AssistantMessage,
		options: {
			settings?: Record<string, unknown>;
			roles?: Record<string, string>;
			models?: readonly Model<Api>[];
			sessionManager?: SessionManager;
		} = {},
	) {
		const settings = Settings.isolated({ "edit.mode": "magic", ...options.settings });
		const roles: Record<string, string> = { smol: "llama.cpp/apply-model", ...options.roles };
		for (const role in roles) settings.setModelRole(role, roles[role]);
		const session = makeSession(cwd, settings, {
			sessionManager: options.sessionManager,
			modelRegistry: {
				getAvailable: () => options.models ?? [APPLY_MODEL],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
		});
		const calls: Array<{ messages: Message[]; tools: Tool[] | undefined; options: SimpleStreamOptions | undefined }> =
			[];
		vi.spyOn(ai, "completeSimple").mockImplementation((model, context, options) => {
			calls.push({ messages: [...context.messages], tools: context.tools, options });
			return Promise.resolve(respond(context.messages, model, options));
		});
		return { tool: new EditTool(session), calls };
	}

	/** Answers the first turn with `calls`, then DONE. */
	const once =
		(...calls: Call[]) =>
		(messages: Message[]) =>
			messages.length === 1 ? toolMsg(calls) : DONE;

	it("takes a `# path` payload, drives the apply tools, and returns the applied diff", async () => {
		const cwd = await dirWith({ "sample.ts": SOURCE });
		const { tool, calls } = magicTool(cwd, once(replace("return sum;", "return sum + 1;")));
		expect(tool.parameters).toBe(magicEditSchema);
		const input = "# sample.ts\n- Make total return sum + 1.";
		expect(tool.matcherPaths({ input })).toEqual(["sample.ts"]);
		const result = await tool.execute("call", { input });
		expect(calls).toHaveLength(2);
		expect(textOf(calls[0].messages[0]!.content)).toContain("Make total return sum + 1.");
		expect(await Bun.file(path.join(cwd, "sample.ts")).text()).toBe(SOURCE.replace("return sum;", "return sum + 1;"));
		expect(result.isError).toBeFalsy();
		expect(result.details?.diff).toContain("return sum + 1;");
	});

	it("edits an oversized file through search even when the description names no lines", async () => {
		// 3,200 lines: exceeds half of the apply model's 32,768-token window.
		const source = longSource(400);
		const cwd = await dirWith({ "sample.ts": source });
		const turns = [
			toolMsg([{ name: "search", arguments: { query: "doubled - 300;" } }]),
			toolMsg([replace("return doubled - 300;", "return doubled + 300;")]),
			DONE,
		];
		const { tool, calls } = magicTool(cwd, () => turns.shift()!);
		await tool.execute("call", { input: "# sample.ts\n- Flip the minus sign in the 300th helper." });
		expect(calls).toHaveLength(3);
		expect(textOf(calls[0].messages[0]!.content)).toContain("⋮ Open more of the file");
		expect(lastText(calls[1].messages)).toContain("return doubled - 300;");
		expect(await Bun.file(path.join(cwd, "sample.ts")).text()).toBe(
			source.replace("doubled - 300;", "doubled + 300;"),
		);
	});

	it("refuses edits written against a file that changed while the model was answering", async () => {
		const cwd = await dirWith({ "sample.ts": SOURCE });
		const file = path.join(cwd, "sample.ts");
		const changed = SOURCE.replace("let sum = 0;", "let sum = 10;");
		const { tool } = magicTool(cwd, messages => {
			if (messages.length > 1) return DONE;
			// Someone else saves the file between the read and the commit.
			fs.writeFileSync(file, changed);
			return toolMsg([replace("\tconsole.log(sum);\n", "")]);
		});
		const error = await rejectionOf(
			tool.execute("call", { input: "# sample.ts\n- Delete the `console.log(sum);` line." }),
		);
		expect(String(error)).toContain("changed");
		expect(await Bun.file(file).text()).toBe(changed);
	});

	it("lets edit.magic.model name a role, which then replaces the smol role as the apply model", async () => {
		const cwd = await dirWith({ "sample.ts": SOURCE });
		const used: string[] = [];
		const respond = once(replace("return sum;", "return sum + 1;"));
		const { tool } = magicTool(
			cwd,
			(messages, model) => {
				used.push(model.id);
				return respond(messages);
			},
			{
				settings: { "edit.magic.model": "@apply" },
				roles: { apply: "llama.cpp/role-model" },
				models: [APPLY_MODEL, { ...APPLY_MODEL, id: "role-model" }],
			},
		);
		await tool.execute("call", { input: "# sample.ts\n- Make total return sum + 1." });
		expect(used).toEqual(["role-model", "role-model"]);
	});

	it("preserves checkoutNotice on perFileResults when a multi-file magic edit touches a sibling worktree", async () => {
		using tempDir = TempDir.createSync("omp-magic-worktree-");
		const { cwd, paths } = await initWorktreeFixture(tempDir, [{ name: "linked", branch: "preview" }], {
			files: { "local.ts": "export const value = 1;\n" },
		});
		const { tool } = magicTool(cwd, once(replace("export const value = 1;", "export const value = 2;")));
		const result = await tool.execute("magic-multi-worktree", {
			input: `# local.ts\n- Change value to 2.\n# ${path.join(paths.linked, "local.ts")}\n- Change value to 2.\n`,
		});
		expect(result.isError).toBeUndefined();
		expect(result.details?.perFileResults?.map(r => r.checkoutNotice)).toEqual([
			undefined,
			"Edited worktree: preview (session: main)",
		]);
	});

	it("applies each file of a batch on its own and reports the one that was refused", async () => {
		const cwd = await dirWith({ "first.ts": SOURCE, "second.ts": "export const limit = 1;\n" });
		const second = once(replace("limit = 1", "limit = 2"));
		const { tool } = magicTool(cwd, messages =>
			textOf(messages[0]!.content).includes("first.ts")
				? textMsg("CANNOT: `missing` is not in first.ts")
				: second(messages),
		);
		const result = await tool.execute("call", {
			input: "# first.ts\n- Rename `missing`.\n# second.ts\n- Set limit to 2.",
		});
		expect(result.isError).toBeUndefined();
		expect(await Bun.file(path.join(cwd, "first.ts")).text()).toBe(SOURCE);
		expect(await Bun.file(path.join(cwd, "second.ts")).text()).toBe("export const limit = 2;\n");
		expect(textOf(result.content)).toContain("[first.ts] not applied");
	});

	it("keeps each file in its own provider session and releases both sessions when finished", async () => {
		const cwd = await dirWith({ "first.ts": SOURCE, "second.ts": "export const limit = 1;\n" });
		const codexApplyModel = {
			...APPLY_MODEL,
			id: "codex-apply-model",
			api: "openai-codex-responses",
			provider: "openai-codex",
		} as Model<Api>;
		const applySecond = once(replace("limit = 1", "limit = 2"));
		const states = new Map<string, ProviderSessionState>();
		const { tool, calls } = magicTool(
			cwd,
			(messages, _model, options) => {
				if (options?.sessionId && options.providerSessionState && !states.has(options.sessionId)) {
					const state = { close: vi.fn(), releaseSession: vi.fn() } satisfies ProviderSessionState;
					states.set(options.sessionId, state);
					options.providerSessionState.set("test-provider", state);
				}
				return textOf(messages[0]!.content).includes("first.ts")
					? textMsg("CANNOT: `missing` is not in first.ts")
					: applySecond(messages);
			},
			{
				settings: { "providers.openaiWebsockets": "off" },
				roles: { smol: "openai-codex/codex-apply-model" },
				models: [codexApplyModel],
			},
		);
		const result = await tool.execute("call", {
			input: "# first.ts\n- Rename `missing`.\n# second.ts\n- Set limit to 2.",
		});
		expect(result.isError).toBeUndefined();

		const [first, second, retry] = ["first.ts", "second.ts"].flatMap(file =>
			calls.filter(call => textOf(call.messages[0]!.content).includes(file)).map(call => call.options!),
		);
		expect(calls).toHaveLength(3);
		expect(first!.sessionId).not.toBe(second!.sessionId);
		expect(first!.providerSessionState).not.toBe(second!.providerSessionState);
		expect(retry!.sessionId).toBe(second!.sessionId);
		expect(retry!.providerSessionState).toBe(second!.providerSessionState);
		for (const call of calls) expect(call.options!.preferWebsockets).toBe(false);
		expect(states.size).toBe(2);
		for (const [sessionId, state] of states) {
			expect(state.releaseSession).toHaveBeenCalledWith(sessionId);
			expect(state.close).toHaveBeenCalledTimes(1);
		}
	});

	it("journals magic-edit usage without persisting file excerpts", async () => {
		const cwd = await dirWith({ "sample.ts": SOURCE });
		const sessionManager = SessionManager.inMemory();
		const billedTool = toolMsg([replace("return sum;", "return sum + 1;")]);
		billedTool.usage.cost.total = 0.25;
		const billedDone = textMsg("DONE");
		billedDone.usage.cost.total = 0.15;
		const { tool } = magicTool(cwd, messages => (messages.length === 1 ? billedTool : billedDone), {
			sessionManager,
		});
		const result = await tool.execute("call", { input: "# sample.ts\n- Make total return sum + 1." });
		expect(result.isError).toBeFalsy();
		const journaled = sessionManager
			.getEntries()
			.filter((entry): entry is ModelUsageEntry => entry.type === "model_usage");
		expect(journaled).toHaveLength(2);
		expect(journaled.every(entry => entry.purpose === "magic-edit")).toBe(true);
		expect(journaled.map(entry => entry.usage.cost.total)).toEqual([0.25, 0.15]);
		expect(journaled.every(entry => entry.completion === undefined)).toBe(true);
		expect(sessionManager.getUsageStatistics().cost).toBeCloseTo(0.4, 10);
	});

	it.each([
		{
			label: "runs text calls when tools.textToolCallModels allows the apply model over global false",
			settings: {
				"tools.textToolCalls": false,
				"tools.textToolCallModels": { "llama.cpp/apply-model": true },
			},
			roles: { smol: "llama.cpp/apply-model" },
			models: [APPLY_MODEL],
			allowed: true,
		},
		{
			label: "refuses text calls when tools.textToolCallModels disables the apply model over global true",
			settings: {
				"tools.textToolCalls": true,
				"tools.textToolCallModels": { "llama.cpp/apply-model": false },
			},
			roles: { smol: "llama.cpp/apply-model" },
			models: [APPLY_MODEL],
			allowed: false,
		},
		{
			label: "refuses text calls on a host known for native tool calls even when global and per-model are true",
			settings: {
				"tools.textToolCalls": true,
				"tools.textToolCallModels": { "deepseek/deepseek-v4-pro": true },
			},
			roles: { smol: "deepseek/deepseek-v4-pro" },
			models: [
				buildModel({
					id: "deepseek-v4-pro",
					name: "DeepSeek V4 Pro",
					api: "openai-completions",
					provider: "deepseek",
					baseUrl: "https://api.deepseek.com/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 32_768,
					maxTokens: 4096,
				}),
			],
			allowed: false,
		},
	])("$label", async ({ settings, roles, models, allowed }) => {
		const cwd = await dirWith({ "sample.ts": SOURCE });
		const written = fenced("tool_code", '[replace(old_string="return sum;", new_string="return 0;")]');
		const { tool, calls } = magicTool(
			cwd,
			messages => {
				if (messages.length === 1) return textMsg(written);
				return messages.some(message => message.role === "toolResult")
					? DONE
					: toolMsg([replace("return sum;", "return sum + 1;")]);
			},
			{ settings, roles, models },
		);
		await tool.execute("call", { input: "# sample.ts\n- Update the return value." });
		expect(calls.map(call => call.options?.textToolCalls)).toEqual(calls.map(() => allowed));
		if (allowed) {
			expect(await Bun.file(path.join(cwd, "sample.ts")).text()).toBe(SOURCE.replace("return sum;", "return 0;"));
		} else {
			expect(await Bun.file(path.join(cwd, "sample.ts")).text()).toBe(
				SOURCE.replace("return sum;", "return sum + 1;"),
			);
		}
	});

	it("saves a replace the provider healed from DSML text when text calls are allowed for the apply model", async () => {
		const cwd = await dirWith({ "sample.ts": SOURCE });
		const model = buildModel({
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			api: "openai-completions",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 4096,
		});
		const settings = Settings.isolated({
			"edit.mode": "magic",
			"tools.textToolCalls": false,
			"tools.textToolCallModels": { "llama.cpp/deepseek-v4-flash": true },
		});
		settings.setModelRole("smol", "llama.cpp/deepseek-v4-flash");
		const session = makeSession(cwd, settings, {
			modelRegistry: {
				getAvailable: () => [model],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
		});
		const chunk = (delta: object, finish_reason: string | null = null) => ({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 0,
			model: "deepseek-v4-flash",
			choices: [{ index: 0, delta, finish_reason }],
		});
		const sse = (events: unknown[]) =>
			new Response(
				events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		const healed =
			'<|DSML|tool_calls>\n<|DSML|invoke name="replace">\n' +
			'<|DSML|parameter name="old_string" string="true">return sum;</|DSML|parameter>\n' +
			'<|DSML|parameter name="new_string" string="true">return 0;</|DSML|parameter>\n' +
			"</|DSML|invoke>\n</|DSML|tool_calls>";
		const bodies: Array<{ messages: Array<{ role: string }> }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string }> };
				bodies.push(body);
				const answered = body.messages.some(message => message.role === "tool");
				return answered
					? sse([chunk({ content: "DONE" }), chunk({}, "stop"), "[DONE]"])
					: sse([chunk({ content: healed }), chunk({}, "stop"), "[DONE]"]);
			}),
		);
		const tool = new EditTool(session);
		const result = await tool.execute("call", { input: "# sample.ts\n- Update the return value." });
		expect(result.isError).toBeFalsy();
		expect(bodies).toHaveLength(2);
		expect(await Bun.file(path.join(cwd, "sample.ts")).text()).toBe(SOURCE.replace("return sum;", "return 0;"));
	});
});

describe("call intake", () => {
	const changedReturn = "return sum + 1;";
	const updateReturn = replace("return sum;", changedReturn);
	const revised = SOURCE.replace("return sum;", changedReturn);

	it.each([
		{
			shape: "a bare Python line amid prose, with mixed quotes and escapes",
			turns: [
				String.raw`I'll update the return value.
replace(old_string="return sum;", new_string='return sum + \x31;', replace_all=True)`,
			],
			tools: ["replace"],
		},
		{
			shape: "a tool_code fence with multiline triple-quoted Python strings",
			turns: [
				fenced(
					"tool_code",
					`replace(old_string="""\tconsole.log(sum);\n\treturn sum;""",
new_string="""\tconsole.log(sum);\n\treturn sum + 1;""", replace_all=False)`,
				),
			],
			tools: ["replace"],
		},
		{
			shape: "a tool_response fence with a singleton Python call list",
			turns: [
				fenced("tool_response", "[read(start_line=7, end_line=7)]"),
				`replace(old_string='''return sum;''', new_string="${changedReturn}")`,
			],
			tools: ["read", "replace"],
		},
		{
			shape: "a python fence with several calls in one list",
			turns: [
				fenced(
					"python",
					`[read(start_line=7, end_line=7),
replace(old_string='return sum;', new_string='${changedReturn}', replace_all=None),
search(query='${changedReturn}')]`,
				),
			],
			tools: ["read", "replace", "search"],
		},
	])("runs $shape and writes the edited draft", async ({ turns, tools }) => {
		const { transcripts, read } = await applied([...turns.map(textMsg), DONE]);
		expect(results(transcripts.at(-1)!).map(({ name, error }) => ({ name, error }))).toEqual(
			tools.map(name => ({ name, error: false })),
		);
		expect(await read()).toBe(revised);
	});

	it("takes Python literals in fenced JSON without translating words inside replacement text", async () => {
		const { read } = await applied([
			textMsg(
				fenced(
					"json",
					`[
{"replace":{"old_string":"let sum = 0;","new_string":"let sum = 1;","replace_all":True}},
{"replace":{"old_string":"return sum;","new_string":"return sum + 1; // False None True","replace_all":None}},
{"replace":{"old_string":"console.log(sum);","new_string":"console.info(sum);","replace_all":False}}
]`,
				),
			),
			DONE,
		]);
		expect(await read()).toBe(
			revised
				.replace("let sum = 0;", "let sum = 1;")
				.replace("console.log", "console.info")
				.replace(changedReturn, `${changedReturn} // False None True`),
		);
	});

	it("normalizes native null options, boolean strings and integer strings against tool schemas", async () => {
		const content = `${SOURCE}// return sum;\n`;
		const { transcripts, read } = await applied(
			[
				toolMsg([
					{ name: "read", arguments: { start_line: "7", end_line: "7" } },
					replace("console.log", "console.info", { replace_all: null }),
					replace("let sum = 0;", "let sum = 1;", { replace_all: "false" }),
					replace("return sum;", changedReturn, { replace_all: "true" }),
				]),
				DONE,
			],
			content,
		);
		expect(results(transcripts[1])[0]).toMatchObject({ error: false, text: expect.stringContaining("Lines 7-7") });
		expect(await read()).toBe(
			content
				.replace("console.log", "console.info")
				.replace("let sum = 0;", "let sum = 1;")
				.replaceAll("return sum;", changedReturn),
		);
	});

	it("reports glued native JSON objects that disagree instead of dispatching partial arguments", async () => {
		const error = "Unexpected non-whitespace after JSON object";
		const __rawJson = '{"old_string":"return sum;","new_string":"return sum + 999;"}{"old_string":"return sum;"}';
		const { transcripts, read } = await applied([
			toolMsg([{ name: "replace", arguments: { __parseError: error, __rawJson } }]),
			toolMsg([updateReturn]),
			DONE,
		]);
		const [result] = results(transcripts[1]);
		expect(result.error).toBe(true);
		for (const part of ["Malformed replace arguments", error, "one JSON object per call"])
			expect(result.text).toContain(part);
		expect(await read()).toBe(revised);
	});

	it("runs one native call when all glued JSON objects represent the same arguments", async () => {
		const new_string = '// } { "quoted"\n\treturn sum + 1;';
		const old_string = "return sum;";
		const object = JSON.stringify({ old_string, new_string });
		const repeated = JSON.stringify({ new_string, old_string });
		const __parseError = "Unexpected non-whitespace after JSON object";
		const { transcripts, read } = await applied([
			toolMsg([{ name: "replace", arguments: { __parseError, __rawJson: `${object} \n ${repeated}${object}` } }]),
			DONE,
		]);
		expect(results(transcripts[1])).toMatchObject([{ name: "replace", error: false }]);
		expect(await read()).toBe(SOURCE.replace(old_string, new_string));
	});

	it("reports the original error when an identical failed replace is retried", async () => {
		const { transcripts, read } = await applied([
			toolMsg([replace("return missing;", changedReturn)]),
			toolMsg([{ name: "replace", arguments: { new_string: changedReturn, old_string: "return missing;" } }]),
			toolMsg([updateReturn]),
			DONE,
		]);
		const [first, retry] = results(transcripts[2]);
		expect(first.error).toBe(true);
		expect(retry.error).toBe(true);
		expect(retry.text).toContain("already failed");
		expect(retry.text).toContain(first.text);
		expect(await read()).toBe(revised);
	});

	it("reports an already applied replace without repeating it or preventing DONE", async () => {
		const once = replace("return sum;", "// once\n\treturn sum;");
		const { transcripts, read } = await applied([toolMsg([once]), toolMsg([once]), DONE]);
		expect(results(transcripts[2])[1]).toMatchObject({
			error: true,
			text: expect.stringContaining("already applied"),
		});
		expect(await read()).toBe(SOURCE.replace("return sum;", "// once\n\treturn sum;"));
	});

	it("does not run a call written as text while text tool calls are off", async () => {
		const written = fenced("tool_code", '[replace(old_string="return sum;", new_string="return 0;")]');
		const { transcripts, read, outcome } = await run(
			[textMsg(written), toolMsg([updateReturn]), DONE],
			SOURCE,
			"described change",
			false,
		);
		await outcome;
		expect(lastText(transcripts[1])).not.toContain("fenced block");
		expect(await read()).toBe(revised);
	});

	it.each([
		[
			"ordinary prose",
			'I can use replace(old_string="return sum;", new_string="return sum + 999;") for this.',
			"Apply the requested changes",
		],
		["positional arguments", 'replace("return sum;", "return sum + 999;")', "native tool calls"],
		[
			"a nonliteral expression",
			'replace(old_string="return sum;", new_string="return " + "sum + 999;")',
			"native tool calls",
		],
		[
			"an unknown tool in a call list",
			'[replace(old_string="return sum;", new_string="return sum + 999;"), write()]',
			"native tool calls",
		],
		[
			"malformed fenced call text",
			fenced("tool_code", '[replace(old_string="return sum;" new_string="return sum + 999;")]'),
			"native tool calls",
		],
	])("dispatches nothing for %s and gives feedback", async (shape, malformed, feedback) => {
		const { transcripts, read } = await applied([textMsg(malformed), toolMsg([updateReturn]), DONE]);
		expect(results(transcripts[1])).toEqual([]);
		const text = lastText(transcripts[1]);
		expect(text).toContain(feedback);
		if (shape !== "ordinary prose") {
			expect(text).toContain("one JSON object per call");
			expect(text).toContain("fenced block");
		}
		expect(await read()).toBe(revised);
	});
});
