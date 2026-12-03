import { afterAll, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { HTMLElement, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { Marked } from "@oh-my-pi/pi-utils/marked";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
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
