import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { getBlob, registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { TempDir } from "@oh-my-pi/pi-utils";
import "../../src/ui/styles/figures";
import "../../src/ui/styles/messages";
import "../../src/ui/styles/transcript/exec-run";
import "../../src/ui/styles/transcript/read-group";
import { printRows } from "../../src/ui/print-rows";
import { lspPresenter } from "../../src/ui/tools/lsp";
import { ExecRun, ExecRunBlock } from "../../src/ui/transcript/exec-run";
import { EmbedFigure } from "../../src/ui/transcript/figures";
import { imageLinkTarget, setImageBlobWriter } from "../../src/ui/transcript/image-links";
import { AssistantMessageBlock } from "../../src/ui/transcript/messages/assistant-message";
import { SkillMessage } from "../../src/ui/transcript/messages/skill-message";
import { UserMessage } from "../../src/ui/transcript/messages/user-message";
import { ReadGroup, ReadGroupBlock } from "../../src/ui/transcript/read-group";
import { ToolBlock } from "../../src/ui/transcript/tool-block";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { withLargeMetadata } from "../helpers/jpeg-metadata";
import { type ToolTextInput, toolCall } from "../helpers/tool-text";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const image = { type: "image" as const, data: png, mimeType: "image/png" };
const project = path.resolve("/tmp/omp-project");
const absolute = (file: string) => path.join(project, file);
const uri = (file: string) => pathToFileURL(absolute(file)).href;
const file = "src/a.ts";
const theme = currentTheme();

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterAll(() => {
	setCurrentTheme(theme);
	resetSettingsForTest();
});

function links(rendered: string): string[] {
	return Array.from(rendered.matchAll(/\x1b\]8;[^;]*;([^\x1b\x07]+)(?:\x1b\\|\x07)/g), match => match[1]!);
}

function render(view: () => JSXNode, width = 200, hyperlinks = true): string {
	return printRows(view, width, { hyperlinks }).join("\n");
}

function card(name: string, args: unknown, details?: unknown): string[] {
	const call = toolCall({
		name,
		args,
		expanded: true,
		result: details === undefined ? undefined : ({ content: [], details } as never),
	});
	return links(render(() => ToolBlock({ call })));
}

function session(cwd: string): ToolSession {
	return { cwd, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings: Settings.isolated() };
}

it.each(["text read", "image read", "write"])("links the resolved file from a real %s result", async operation => {
	using temp = TempDir.createSync("omp-hyperlink-");
	const target = temp.join(operation === "image read" ? "task.png" : "task.txt");
	const args = { path: target };
	const context = session(temp.path());
	let result: ToolTextInput["result"];
	const name = operation === "write" ? "write" : "read";
	if (name === "write") {
		result = await new WriteTool(context).execute("write", { ...args, content: "hello\n" });
	} else {
		await Bun.write(target, operation === "image read" ? Buffer.from(png, "base64") : "hello\nworld\n");
		result = await new ReadTool(context).execute("read", args);
	}
	const call = toolCall({ name, args, result });
	expect(links(render(() => ToolBlock({ call })))).toContain(pathToFileURL(target).href);
});

it("links pending read and write paths, removing the read selector", () => {
	expect(card("read", { path: `${absolute(file)}:5-9` })).toContain(uri(file));
	const call = toolCall({ name: "write", args: { path: absolute(file), content: "x\n" }, partial: true });
	expect(links(render(() => ToolBlock({ call })))).toContain(uri(file));
});

it("links the edit result's absolute path instead of the relative input, only on terminals with OSC 8", () => {
	const call = toolCall({
		name: "edit",
		args: { path: file },
		renderContext: { editMode: "hashline" },
		result: { content: [], details: { diff: "+1|// x", op: "update", path: absolute(file) } },
	});
	const view = () => ToolBlock({ call });
	const actual = links(render(view));
	expect(actual).toContain(uri(file));
	expect(actual).not.toContain(pathToFileURL(path.resolve("/src/a.ts")).href);
	expect(links(render(view, 200, false))).toEqual([]);
});

it("links both files in an edit move", () => {
	const details = { op: "update", sourcePath: absolute(file), path: absolute("src/b.ts"), move: "src/b.ts" };
	expect(card("edit", { path: file, rename: "src/b.ts" }, details)).toEqual(
		expect.arrayContaining([uri(file), uri("src/b.ts")]),
	);
});

it.each(["grep", "ast_grep", "ast_edit"])("resolves scoped %s output against cwd rather than the scope path", name => {
	const base = { cwd: project, searchPath: absolute("src"), scopePath: "src", filesSearched: 1 };
	const details =
		name === "ast_edit"
			? {
					...base,
					totalReplacements: 1,
					filesTouched: 1,
					applied: true,
					displayContent: "# src/\n## a.ts (1 replacement)\n-3│a\n+3│b",
				}
			: {
					...base,
					matchCount: 1,
					fileCount: 1,
					limitReached: false,
					displayContent: `# src/\n## a.ts${name === "grep" ? "#ABCD" : ""}\n*12│needle`,
				};
	const args =
		name === "grep"
			? { pattern: "needle" }
			: name === "ast_grep"
				? { pat: "needle" }
				: { ops: [{ pat: "a", out: "b" }] };
	const actual = card(name, args, details);
	expect(actual).toContain(uri(file));
	expect(actual).not.toContain(uri("src/src/a.ts"));
	if (name === "grep") expect(actual.filter(link => link === uri(file))).toHaveLength(2);
});

it("links headerless single-file grep rows and scope to the searched file", () => {
	const actual = card(
		"grep",
		{ pattern: "needle", path: file },
		{
			matchCount: 1,
			fileCount: 1,
			cwd: project,
			searchPath: absolute(file),
			scopePath: file,
			displayContent: "*12│needle",
		},
	);
	expect(actual.filter(link => link === uri(file))).toHaveLength(2);
});

it("links find hits, passages and virtual paths, but does not link glob directories", () => {
	const found = card(
		"find",
		{ query: "retry" },
		{
			cwd: project,
			hits: [
				{ rel: file, contentScore: 0.9, linesSeen: 10, ranges: [{ start: 3, end: 5, p: 0.9, snippet: "x" }] },
				{ rel: "docs://guide.md", contentScore: 0.5, linesSeen: 4, ranges: [] },
			],
		},
	);
	expect(found.filter(link => link === uri(file))).toHaveLength(2);
	expect(found).toContain("docs://guide.md");
	expect(card("glob", { pattern: "*" }, { fileCount: 2, files: [file, "src/"], cwd: project })).toEqual([uri(file)]);
});

it("gives a language-server call head its native file link", () => {
	const view = lspPresenter.call?.(
		{ action: "definition", file: absolute(file) },
		{
			expanded: false,
			isPartial: false,
			argsComplete: true,
			executionStarted: false,
		},
	);
	expect(view?.head?.href).toBe(uri(file));
});

it("links a URL read to its final URL and search titles to their sources", () => {
	const url = "https://example.com/docs";
	const finalUrl = "https://example.com/final";
	const source = "https://example.com/source";
	expect(
		card(
			"read",
			{ path: url },
			{ kind: "url", url, finalUrl, contentType: "text/html", method: "GET", truncated: false, notes: [] },
		),
	).toContain(finalUrl);
	expect(
		card(
			"web_search",
			{ query: "omp" },
			{ response: { provider: "anthropic", sources: [{ title: "Docs", url: source }] } },
		),
	).toContain(source);
});

it("links grouped read rows to files even if a selector is attached", () => {
	const group = new ReadGroup({ showContentPreview: false });
	group.updateArgs({ path: `${absolute(file)}:5-9` }, "a");
	group.updateArgs({ path: absolute("src/b.ts") }, "b");
	expect(links(render(() => ReadGroupBlock({ group })))).toEqual(expect.arrayContaining([uri(file), uri("src/b.ts")]));
});

it("links skill and attachment chips, including an inline chip drawn with the chosen glyph", () => {
	const skill = ".omp/skills/demo/SKILL.md";
	const user = render(
		() =>
			UserMessage({
				model: {
					richText: [
						"use ",
						{ type: "skill", name: "demo", path: absolute(skill) },
						" on ",
						{ type: "image", n: 1, link: absolute("image.png") },
					],
				},
			}),
		80,
	);
	expect(links(user)).toEqual(expect.arrayContaining([uri(skill), uri("image.png")]));
	setCurrentTheme(loadThemeSync("dark", { symbolPreset: "nerd" }));
	try {
		for (const prompt of [undefined, "please /skill:demo this file"]) {
			const rows = render(
				() =>
					SkillMessage({
						content: "Skill body",
						details: { name: "demo", path: absolute(skill), lineCount: 3, prompt },
						expanded: signal(false),
					}),
				80,
			);
			expect(links(rows)).toContain(uri(skill));
			if (prompt)
				expect(Bun.stripANSI(rows)).toContain(
					`please ${presetSymbols("nerd")["icon.extensionSkill"]} demo this file`,
				);
		}
	} finally {
		setCurrentTheme(theme);
	}
});

it.each([
	["img", "out/pic.png", uri("out/pic.png")],
	["iframe", "https://example.com/app", "https://example.com/app"],
	["iframe", "demo/index.html#B", `${uri("demo/index.html")}#B`],
] as const)("links a %s embed to %s", (kind, src, target) => {
	const rows = render(
		() => EmbedFigure({ embed: { kind, src, label: "demo" }, showImages: false, host: { cwd: () => project } }),
		80,
	);
	expect(links(rows)).toContain(target);
});

describe("image placeholders", () => {
	const blob = "blobs/image.png";
	let writes = 0;
	const writeBytes: Buffer[] = [];
	let dispose: () => void;
	beforeAll(() => {
		dispose = setImageBlobWriter(data => {
			writes++;
			writeBytes.push(data);
			return { displayPath: absolute(blob) };
		});
	});
	afterAll(() => dispose());

	function imageCard(name: string, details?: unknown, hyperlinks = true, data = image) {
		const call = toolCall({
			name,
			args: name === "bash" ? { command: "shot" } : {},
			expanded: true,
			result: { content: [data], details } as never,
		});
		call.setShowImages(false);
		return render(() => ToolBlock({ call }), 120, hyperlinks);
	}

	it("links tool images to their existing media file or a blob copy, only if OSC 8 is enabled", () => {
		for (const name of ["custom_tool", "bash"]) expect(links(imageCard(name))).toContain(uri(blob));
		expect(links(imageCard("custom_tool", { mediaPath: absolute("shot.png") }))).toContain(uri("shot.png"));
		const before = writes;
		expect(links(imageCard("custom_tool", undefined, false))).toEqual([]);
		expect(writes).toBe(before);
	});

	it("links a sized JPEG placeholder when the SOF is behind large metadata", async () => {
		const jpeg = await new Bun.Image(Buffer.from(png, "base64")).resize(1200, 600).jpeg().bytes();
		const data = withLargeMetadata(Buffer.from(jpeg)).toString("base64");
		const rows = imageCard("custom_tool", undefined, true, { type: "image", data, mimeType: "image/jpeg" });
		expect(rows).toContain("1200x600");
		expect(links(rows)).toContain(uri(blob));
	});

	it("writes the fallback payload when its blob is no longer registered", () => {
		const bytes = Buffer.concat([Buffer.from(png, "base64"), Buffer.from("tool-output-fallback")]);
		const data = bytes.toString("base64");
		const id = registerBlob(bytes, "image/png");
		releaseBlob(id);
		expect(getBlob(id)).toBeUndefined();
		const before = writes;
		writeBytes.length = 0;
		const part = { type: "image" as const, data, mimeType: "image/png" };
		expect(imageLinkTarget(id, undefined, part)).toBe(absolute(blob));
		expect(writes).toBe(before + 1);
		expect(writeBytes[0]?.equals(bytes)).toBe(true);
	});

	it("links image placeholders in user executions and assistant messages", () => {
		const run = new ExecRun({ kind: "bash", source: "shot", excluded: false, now: () => 0 });
		run.setComplete(0, false, { images: [image], showImages: false });
		expect(links(render(() => ExecRunBlock({ run })))).toContain(uri(blob));
		const message = createAssistantMessage("Here:");
		const model = {
			message: signal({ ...message, content: [...message.content, image] } as never),
			finalized: signal(true),
			now: () => 0,
		};
		expect(links(render(() => AssistantMessageBlock({ model }), 80))).toContain(uri(blob));
	});
});
