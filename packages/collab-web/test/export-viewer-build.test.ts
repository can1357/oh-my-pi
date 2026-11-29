import { afterAll, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, createContext, runInContext, runInNewContext } from "node:vm";
import type { SessionTrace } from "@oh-my-pi/omp-stats/client/traces";
import { type Document, HTMLElement, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils/json";
import { Marked } from "@oh-my-pi/pi-utils/marked";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";
import { buildExportViewer, type ExportViewerMetadata, isExportViewerCheck } from "../scripts/build-export-viewer";
import { assistant, message, TIMESTAMP } from "./helpers/Ucollabweb1";

const temp = TempDir.createSync("@omp-export-viewer-build-");
const outDir = temp.path();
const output = (name: string) => Bun.file(path.join(outDir, name));
const contentAddressed = (digit: string) => `export-viewer-${digit.repeat(64)}.js`;
const obsolete = output(contentAddressed("0"));
const unrelated = output("another-build.js");
const directory = path.join(outDir, contentAddressed("1"));
let metadata: ExportViewerMetadata;
let bytes: Uint8Array<ArrayBuffer>;
let source: string;

beforeAll(async () => {
	await Bun.write(obsolete, "obsolete");
	await Bun.write(unrelated, "unrelated");
	await fs.mkdir(directory);
	metadata = await buildExportViewer({ outDir });
	bytes = await output(metadata.file).bytes();
	source = new TextDecoder().decode(bytes);
});
afterAll(() => temp[Symbol.dispose]());

const sessionHeader = {
	type: "session",
	version: 3,
	id: "shared-runtime",
	timestamp: "2026-01-01T00:00:00Z",
	cwd: "/tmp",
};

/** A page the built viewer ran in. React's scheduled work waits until `flushWork` or `settle` runs it. */
interface ViewerPage {
	context: Context;
	document: Document;
	flushWork(): void;
	/** Runs scheduled work, and the promise callbacks it starts, until none is left. */
	settle(): Promise<void>;
}

/**
 * Runs the built viewer in a page that embeds `session` after a custom theme, with the context globals
 * `globals` adds or replaces (its Markdown and highlight dependencies, say). The lightweight DOM neither
 * upgrades custom elements nor has shadow roots, canvases, observers or layout. Here a custom element gets
 * the tag it was defined with and a light-DOM child as its shadow root, a canvas has no 2D context (the
 * trace views then draw nothing), and an observer observes nothing.
 */
function runViewer(session: unknown, globals: Record<string, unknown>): ViewerPage {
	const { document, window } = parseHTML(
		'<html><head><style id="custom-theme">:root { --accent: red; }</style></head><body><p id="viewer-status">Loading viewer…</p><script id="session-data"></script></body></html>',
	);
	const sessionData = document.getElementById("session-data");
	if (!sessionData) throw new Error("Missing test session data");
	// As the export writes it: a session of any depth, where `JSON.stringify` stops near 40,000 levels.
	sessionData.textContent = Buffer.from(stringifyJsonIteratively(session)!).toBase64();
	Object.defineProperty(window, "location", { value: new URL("https://example.test/export.html") });
	const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
	Object.defineProperty(window, "matchMedia", { value: matchMedia });
	// Ignore transcript layout-only scroll timers and the copy buttons' "Copied" resets.
	const timers = { setTimeout: () => 0, clearTimeout() {} };
	Object.assign(window, timers);
	const createElement = document.createElement.bind(document);
	Object.assign(document, {
		createElement(tagName: string) {
			const element = createElement(tagName);
			if (tagName.toLowerCase() === "canvas") Object.assign(element, { getContext: () => null });
			return element;
		},
	});

	const elements = new Map<string, typeof HTMLElement>();
	const tags = new Map<unknown, string>();
	const scheduled: Array<() => void> = [];
	const flushWork = () => {
		while (scheduled.length > 0) scheduled.shift()?.();
	};
	class Unobserved {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const context = createContext({
		window,
		document,
		HTMLElement: class extends HTMLElement {
			constructor() {
				super(tags.get(new.target) ?? "div", document);
			}
			attachShadow() {
				const root = createElement("div");
				this.append(root);
				return root;
			}
		},
		customElements: {
			get: (name: string) => elements.get(name),
			define: (name: string, element: typeof HTMLElement) => {
				elements.set(name, element);
				tags.set(element, name);
			},
		},
		URL,
		URLSearchParams,
		TextDecoder,
		Uint8Array,
		AbortController,
		DOMException,
		atob,
		navigator: window.navigator,
		localStorage: { getItem: () => null, setItem() {} },
		matchMedia,
		getComputedStyle: (element: HTMLElement) => element.style,
		ResizeObserver: Unobserved,
		MutationObserver: Unobserved,
		devicePixelRatio: 1,
		// Drive React's scheduled work explicitly; ignore canvas frames.
		setImmediate: (callback: () => void) => scheduled.push(callback),
		...timers,
		requestAnimationFrame: () => 0,
		cancelAnimationFrame() {},
		queueMicrotask: (callback: () => void) => scheduled.push(callback),
		performance,
		console,
		...globals,
	});
	runInContext(source, context);
	return {
		context,
		document,
		flushWork,
		async settle() {
			do {
				flushWork();
				// The host's event loop turns only once every pending promise callback (an entry load's, say) ran.
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
			} while (scheduled.length > 0);
		},
	};
}

it("pins the exact uploaded bytes and removes only obsolete content-addressed files", async () => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	expect(metadata).toEqual({
		file: `export-viewer-${digest.toHex()}.js`,
		integrity: `sha256-${digest.toBase64()}`,
		size: bytes.length,
	});
	expect(await output("viewer.generated.json").json()).toEqual(metadata);
	expect(await obsolete.exists()).toBe(false);
	expect(await unrelated.text()).toBe("unrelated");
	expect((await fs.stat(directory)).isDirectory()).toBe(true);
});

it.each(["correct", "file", "integrity", "size"])("checks a %s manifest without rewriting it", async field => {
	const pin =
		field === "correct" ? metadata : { ...metadata, [field]: field === "size" ? metadata.size + 1 : "stale" };
	const original = JSON.stringify(pin);
	const metadataPath = path.join(outDir, `check-${field}.json`);
	await Bun.write(metadataPath, original);
	const check = buildExportViewer({ outDir, metadataPath, check: true });
	if (field === "correct") expect(await check).toEqual(metadata);
	else await expect(check).rejects.toThrow("metadata is stale; run bun run gen:export-viewer --write");
	expect(await Bun.file(metadataPath).text()).toBe(original);
	expect(await output(metadata.file).bytes()).toEqual(bytes);
});

it("checks in CI unless --write is passed, but --check always wins", () => {
	expect(isExportViewerCheck([], {})).toBe(false);
	expect(isExportViewerCheck([], { CI: "true" })).toBe(true);
	expect(isExportViewerCheck(["--write"], { CI: "true" })).toBe(false);
	expect(isExportViewerCheck(["--check", "--write"], {})).toBe(true);
});

const highlight = (code: string) => ({ value: `<span class="shared-highlight">${code}</span>` });
const hljs = { getLanguage: () => true, highlight, highlightAuto: highlight };

it.each(["Markdown", "Highlight", "initialization"])("reports %s failures as status text", failure => {
	const status = { textContent: "Loading viewer…" };
	const initError = new Error("<img src=x>");
	let mutations = 0;
	runInNewContext(source, {
		ompMarkdown: failure === "Markdown" ? undefined : { Marked },
		hljs: failure === "Highlight" ? undefined : hljs,
		document: {
			getElementById: (id: string) => (id === "viewer-status" ? status : null),
			createElement() {
				mutations++;
				throw initError;
			},
		},
	});
	const initializing = failure === "initialization";
	expect(mutations).toBe(Number(initializing));
	const reason = initializing ? String(initError) : `${failure} dependency failed to load`;
	expect(status.textContent).toBe(`Failed to load viewer: ${reason}`);
});

it("shares Markdown and highlighting with real tool cards without leaking math into the transcript", () => {
	const { document, window } = parseHTML(
		'<!doctype html><html><head><style id="custom-theme">:root { --accent: red; }</style></head><body><p id="viewer-status"></p><script id="session-data"></script></body></html>',
	);
	const text = "$x^2$\n\n```js\nconst transcriptCode = 1;\n```";
	document.getElementById("session-data")!.textContent = Buffer.from(
		JSON.stringify({
			header: { type: "session", version: 3, id: "test", timestamp: TIMESTAMP, cwd: "/tmp" },
			leafId: "reply",
			entries: [message("reply", assistant([{ type: "text", text }]))],
		}),
	).toBase64();
	const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
	Object.defineProperties(window, {
		location: { value: new URL("https://example.test/export.html") },
		matchMedia: { value: matchMedia },
	});
	const elements = new Map<string, typeof HTMLElement>();
	const work: Array<() => void> = [];
	const enqueue = (callback: () => void) => work.push(callback);
	const flush = () => {
		while (work.length) work.shift()!();
	};
	const context = createContext({
		window,
		document,
		ompMarkdown: { Marked },
		hljs,
		matchMedia,
		URL,
		URLSearchParams,
		TextDecoder,
		Uint8Array,
		atob,
		performance,
		console,
		navigator: window.navigator,
		HTMLElement: class extends HTMLElement {
			constructor() {
				super("omp-tool-view", document);
			}
		},
		customElements: { get: elements.get.bind(elements), define: elements.set.bind(elements) },
		localStorage: { getItem: () => null, setItem() {} },
		getComputedStyle: (element: HTMLElement) => element.style,
		// React work is explicit; transcript layout-only timers are irrelevant in this DOM.
		setImmediate: enqueue,
		queueMicrotask: enqueue,
		setTimeout: () => 0,
		clearTimeout() {},
	});
	runInContext(source, context);
	const status = document.getElementById("viewer-status");
	expect(status, status?.textContent ?? "").toBeNull();
	expect(document.getElementById("custom-theme")?.previousElementSibling?.getAttribute("data-omp-export-viewer")).toBe(
		"",
	);
	const transcript = document.querySelector(".assistant-message");
	expect(transcript?.textContent).toContain("$x^2$");
	expect(transcript?.querySelector("math")).toBeNull();
	expect(transcript?.querySelector(".shared-highlight")?.textContent).toContain("const transcriptCode = 1;");

	const tex = "$x^2$";
	const code = "const toolCode = 2;";
	const cell = { index: 0, output: tex, views: [{ text: tex, view: { kind: "markdown", text: tex } }] };
	const payload = {
		name: "eval",
		args: { language: "js", code },
		defaultOpen: true,
		result: { content: [], details: { cells: [cell] } },
	};
	// The lightweight DOM doesn't auto-upgrade custom elements.
	context.toolPayload = JSON.stringify(payload);
	runInContext(
		`
		const tool = new (customElements.get("omp-tool-view"))();
		tool.setAttribute("payload", toolPayload);
		document.body.appendChild(tool);
		tool.connectedCallback();
	`,
		context,
	);
	try {
		flush();
		expect(document.querySelector("omp-tool-view .tr-md math")).not.toBeNull();
		expect(document.querySelector("omp-tool-view .shared-highlight")?.textContent).toBe(code);
		expect(new Marked().parse(tex, { async: false })).toBe(`<p>${tex}</p>\n`);
	} finally {
		runInContext("tool.remove(); tool.disconnectedCallback();", context);
		flush();
	}
});

// The viewer bundles the dashboard's span drawer, whose JSON views write a value nested past 1,000 levels
// with pi-utils' iterative writer. Bun's browser target gives `node:util/types` no exports, so a writer that
// read its boxed-primitive checks failed in this bundle.
it("shows and copies a span's raw entry nested past 1,000 levels, on one line", async () => {
	const nested = nestedChain(undefined, 2_000);
	const timestamp = "2026-01-01T00:00:01Z";
	const entry = { type: "custom", customType: "deep", id: "deep-1", parentId: null, timestamp, data: nested };
	const start = Date.parse(timestamp);
	const trace = {
		file: "main",
		title: null,
		cwd: null,
		startedAt: start,
		endedAt: start + 1_000,
		mtimeMs: start + 1_000,
		etag: "snapshot",
		tracks: [
			{
				id: "main",
				parentId: null,
				label: "main",
				agent: null,
				model: null,
				file: "main",
				spans: [
					{ id: "main:deep-1", kind: "tool", start, end: start + 500, label: "deep_tool", entryId: entry.id },
				],
				markers: [],
			},
		],
		summary: {
			wallMs: 1_000,
			modelMs: 0,
			toolMs: 500,
			idleMs: 500,
			turns: 0,
			requests: 0,
			toolCalls: 1,
			subagents: 0,
			totalTokens: 0,
			costTotal: 0,
			unpricedRequests: 0,
			toolStats: [],
		},
	} satisfies SessionTrace;
	const copied: string[] = [];
	const errors: unknown[] = [];
	const page = runViewer(
		{ header: sessionHeader, leafId: entry.id, entries: [entry], trace },
		{
			ompMarkdown: { Marked },
			hljs: { getLanguage() {}, highlight() {}, highlightAuto() {} },
			navigator: { clipboard: { writeText: async (text: string) => void copied.push(text) } },
			// Where React reports the render error that unmounts the trace view.
			reportError: (error: unknown) => void errors.push(error),
		},
	);
	const { document } = page;
	const status = document.getElementById("viewer-status");
	expect(status, status?.textContent ?? "").toBeNull();
	// The page gave its parsed session data to the shell's trace element, which a browser then upgrades.
	runInContext(
		`
		const placeholder = document.querySelector("omp-session-trace");
		const trace = new (customElements.get("omp-session-trace"))();
		trace.setAttribute("view", "full");
		trace.sessionData = placeholder.sessionData;
		placeholder.replaceWith(trace);
		trace.connectedCallback();
	`,
		page.context,
	);
	const click = (selector: string, text?: string) => {
		const found = [...document.querySelectorAll(`omp-session-trace ${selector}`)].find(
			element => text === undefined || element.textContent === text,
		);
		if (!found) throw new Error(`Nothing matches ${selector}; reported: ${errors.join("; ")}`);
		(found as HTMLElement).click();
	};
	try {
		await page.settle();
		click("button.traces-row");
		await page.settle();
		click(".traces-inline-detail button", "Raw entry");
		await page.settle();
		click('.traces-inline-detail button[aria-label="Copy raw JSON"]');
		click(".traces-inline-detail button", "Copy");
		await page.settle();

		const expected = stringifyJsonIteratively(entry);
		expect(errors).toEqual([]);
		const shown = document.querySelector("omp-session-trace .traces-inline-detail code")?.textContent;
		expect(shown === expected).toBe(true);
		expect(copied.length).toBe(2);
		expect(copied.every(text => text === expected)).toBe(true);
	} finally {
		runInContext("trace.remove(); trace.disconnectedCallback();", page.context);
		page.flushWork();
	}
}, 30_000);

// A call to a tool the viewer has no view of its own for (an MCP or extension tool) is labelled in the session
// tree and shown in the generic card by its arguments' JSON; a session entry nests as deep as `JSON.parse` reads,
// past the browser's `JSON.stringify`, which failed the whole page ("Failed to load viewer"). JSON can also carry
// a `toJSON` key that is not a function, which `JSON.stringify` writes as a key like the rest: the card took
// arguments holding one as shallow and showed `[object Object]` once `JSON.stringify` ran out of stack.
for (const [levels, toJSONKey] of [
	[0, false],
	[50_000, false],
	[50_000, true],
] as const) {
	it(`labels and shows a call to an unnamed tool whose arguments nest ${levels.toLocaleString("en-US")} levels${toJSONKey ? " and hold a toJSON key" : ""}`, () => {
		let args = nestedChain(undefined, levels);
		if (toJSONKey) args = { toJSON: null, ...args };
		const timestamp = "2026-01-01T00:00:01Z";
		const page = runViewer(
			{
				header: sessionHeader,
				leafId: "result-1",
				entries: [
					{
						type: "message",
						id: "assistant-1",
						parentId: null,
						timestamp,
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "call-1", name: "inspect_deep", arguments: args }],
							stopReason: "toolUse",
							timestamp: 1,
						},
					},
					{
						type: "message",
						id: "result-1",
						parentId: "assistant-1",
						timestamp,
						message: {
							role: "toolResult",
							toolCallId: "call-1",
							toolName: "inspect_deep",
							content: [{ type: "text", text: "ok" }],
							isError: false,
							timestamp: 2,
						},
					},
				],
			},
			{ ompMarkdown: { Marked }, hljs: { getLanguage() {}, highlight() {}, highlightAuto() {} } },
		);
		const { document } = page;
		const status = document.getElementById("viewer-status");
		expect(status, status?.textContent ?? "").toBeNull();

		const json = stringifyJsonIteratively(args)!;
		const labels = [...document.querySelectorAll(".tree-role-tool")].map(element => element.textContent);
		expect(labels).toContain(`[inspect_deep: ${json.slice(0, 40)}${json.length > 40 ? "..." : ""}]`);

		// The page hands the card its call through the element's data key; a browser then upgrades the element.
		runInContext(
			`
			const placeholder = document.querySelector("omp-tool-view");
			const tool = new (customElements.get("omp-tool-view"))();
			tool.setAttribute("data-key", placeholder.getAttribute("data-key"));
			placeholder.replaceWith(tool);
			tool.connectedCallback();
		`,
			page.context,
		);
		try {
			page.flushWork();
			// Checked before the card opens: a card that takes such arguments as shallow indents them with
			// `JSON.stringify`, whose text grows with the square of the depth (gigabytes at 40,000 levels).
			const head = document.querySelector("omp-tool-view .tv-head") as HTMLElement | null;
			expect(head?.textContent ?? "").toContain(json.length > 96 ? `${json.slice(0, 96)}…` : json);
			head?.click();
			page.flushWork();
			const shown = document.querySelector("omp-tool-view .tv-out pre")?.textContent ?? "";
			if (levels === 0) {
				expect(shown).toBe(JSON.stringify(args, null, 2));
			} else {
				// One line, cut: the start of the arguments' JSON and an ellipsis.
				expect(shown.length).toBeLessThan(json.length);
				expect(shown === `${json.slice(0, shown.length - 1)}…`).toBe(true);
			}
		} finally {
			runInContext("tool.remove(); tool.disconnectedCallback();", page.context);
			page.flushWork();
		}
	}, 30_000);
}

// An extension's custom message is shown by its content, written as JSON when it is not a string; a session entry
// nests as deep as `JSON.parse` reads, past the browser's `JSON.stringify`, which failed the whole page.
for (const levels of [0, 50_000]) {
	it(`shows a custom message whose content nests ${levels.toLocaleString("en-US")} levels`, () => {
		const content = nestedChain(undefined, levels);
		const { document } = runViewer(
			{
				header: sessionHeader,
				leafId: "custom-1",
				entries: [
					{
						type: "custom_message",
						id: "custom-1",
						parentId: null,
						timestamp: "2026-01-01T00:00:01Z",
						customType: "probe",
						content,
						display: true,
					},
				],
			},
			{ ompMarkdown: { Marked }, hljs: { getLanguage() {}, highlight() {}, highlightAuto() {} } },
		);
		const status = document.getElementById("viewer-status");
		expect(status, status?.textContent ?? "").toBeNull();

		const shown = document.querySelector(".hook-message .markdown-content")?.textContent?.trim();
		expect(shown === stringifyJsonIteratively(content)).toBe(true);
	}, 30_000);
}
