/**
 * Regression: the fullscreen transcript viewer must align header, body, and footer on one gutter.
 * Transcript components carry their own 1-column pad, so the viewer must not add a second one
 * (the reported "title shift"). Also covers scrolling, local tailing, and remote polling.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type {
	AgentHubRemote,
	AgentHubRemoteTranscript,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const TS = new Date().toISOString();
const HEADER = `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "adv", timestamp: TS, cwd: "/tmp" })}\n`;
const OVERSIZED = "transcript entry exceeds transcript fetch cap (4194304 bytes)";

function entry(id: string, message: Record<string, unknown>): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: TS, message })}\n`;
}

function userLine(id: string, content: string): string {
	return entry(id, { role: "user", synthetic: true, attribution: "agent", content: `### ${content}`, timestamp: 0 });
}

/** "qq" has no catalog pricing, so token usage cannot be costed. */
function assistantLine(id: string, text: string, usage?: { input: number; output: number }): string {
	return entry(id, {
		role: "assistant",
		content: [{ type: "text", text }],
		model: "qq",
		provider: "qq",
		usage,
		stopReason: "stop",
		timestamp: 0,
	});
}

/** Header, a PROMPTMARKER user row, then 40 assistant rows: taller than the 24-row viewport. */
const LONG = `${HEADER}${userLine("u0", "PROMPTMARKER")}${Array.from({ length: 40 }, (_, i) =>
	assistantLine(`a${i}`, `Reviewing step ${i}.`),
).join("")}`;

const cleanups: (() => void)[] = [];

function localFile(content: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adv-view-"));
	cleanups.push(() => removeSyncWithRetries(dir));
	const file = path.join(dir, "__advisor.jsonl");
	fs.writeFileSync(file, content);
	return file;
}

function remoteOf(readTranscript: (fromByte: number) => Promise<AgentHubRemoteTranscript>): AgentHubRemote {
	return {
		chat: () => {},
		kill: () => {},
		revive: () => {},
		readTranscript: (_id, fromByte) => readTranscript(fromByte),
	};
}

function openViewer(source: string | AgentHubRemote): LayerTerminal {
	const agents = new AgentRegistry();
	agents.register({
		id: "Main/advisor",
		displayName: "advisor",
		kind: "advisor",
		parentId: "Main",
		session: null,
		sessionFile: typeof source === "string" ? source : undefined,
		status: "parked",
	});
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: "Main/advisor",
		registry: agents,
		remote: typeof source === "string" ? undefined : source,
		terminalRows: () => 24,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
	});
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 80, rows: 24, focusKind: "editor" });
	cleanups.push(() => {
		viewer.dispose();
		model.dispose();
	});
	return viewer;
}

function lines(viewer: LayerTerminal): string[] {
	return viewer.render(80).map(line => Bun.stripANSI(line));
}

function text(viewer: LayerTerminal): string {
	return lines(viewer).join("\n");
}

/** Populates the scroll view, then jumps to the top. */
function scrollTop(viewer: LayerTerminal): void {
	viewer.render(80);
	viewer.handleInput("g");
}

async function settleRemoteRefresh(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("AgentTranscriptViewer", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterAll(() => resetSettingsForTest());
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		// A leaked fs spy would make the next test's sync first load recurse and fail.
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		vi.useRealTimers();
	});

	it("aligns the title and body content on the same gutter", () => {
		const viewer = openViewer(localFile(LONG));
		scrollTop(viewer);
		const rendered = lines(viewer);
		const title = rendered.find(l => l.includes("Agent Hub"));
		const body = rendered.find(l => l.includes("PROMPTMARKER"));
		expect(title && body).toBeTruthy();
		// The body must not sit one column right of the title.
		expect(body!.length - body!.trimStart().length).toBe(title!.length - title!.trimStart().length);
	});

	it("replays an appended tool-result prune onto an already shown tool card", () => {
		const call = entry("assistant", {
			role: "assistant",
			content: [{ type: "toolCall", id: "call", name: "grep", arguments: { pattern: "needle" } }],
			api: "anthropic-messages",
			provider: "test",
			model: "test",
			stopReason: "toolUse",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			timestamp: 1,
		});
		const result = entry("result", {
			role: "toolResult",
			toolCallId: "call",
			toolName: "grep",
			content: [{ type: "text", text: "ORIGINALRESULT" }],
			isError: false,
			timestamp: 2,
		});
		const file = localFile(HEADER + call + result);
		const viewer = openViewer(file);
		viewer.render(80);
		expect(text(viewer)).toContain("ORIGINALRESULT");
		fs.appendFileSync(
			file,
			`${JSON.stringify({
				type: "custom",
				id: "prune",
				parentId: "result",
				timestamp: TS,
				customType: "tool_result_prune",
				data: { results: [{ entryId: "result", notice: "PRUNEDRESULT", prunedAt: 3 }] },
			})}\n`,
		);
		vi.advanceTimersByTime(250);
		const rendered = text(viewer);
		expect(rendered).toContain("PRUNEDRESULT");
		expect(rendered).not.toContain("ORIGINALRESULT");
	});

	it.each([
		["without usage", undefined],
		["with tokens but no cost", { input: 1, output: 2 }],
	])("shows a synthetic assistant reply %s", (_label, usage) => {
		const viewer = openViewer(localFile(HEADER + assistantLine("a0", "SYNTHETICREPLY", usage)));
		scrollTop(viewer);
		expect(text(viewer)).toContain("SYNTHETICREPLY");
	});

	it("uses the first assistant reply's model when no model-change record exists", () => {
		const viewer = openViewer(localFile(HEADER + assistantLine("a0", "SYNTHETICREPLY")));
		scrollTop(viewer);
		expect(text(viewer)).toContain("qq");
	});

	it("collapses synthetic advisor inputs on cold open and expands their body on ctrl+o", () => {
		// A body far larger than the viewport must not be laid out until ctrl+o.
		const body = Array.from({ length: 500 }, (_, i) => `- SYNTHBODYMARKER line ${i}`).join("\n");
		const viewer = openViewer(
			localFile(`${HEADER}${userLine("u0", `Session update\n\n${body}`)}${assistantLine("a0", "Advice.")}`),
		);
		scrollTop(viewer);
		const collapsed = lines(viewer);
		expect(collapsed.join("\n")).not.toContain("SYNTHBODYMARKER");
		expect(collapsed.some(l => /Session update .* line/.test(l))).toBe(true);

		viewer.handleInput("\x0f");
		scrollTop(viewer);
		expect(text(viewer)).toContain("SYNTHBODYMARKER");
	});

	it("scrolls the visible window with g", () => {
		const viewer = openViewer(localFile(LONG));
		const atBottom = text(viewer);
		viewer.handleInput("g");
		const atTop = text(viewer);
		expect(atTop).toContain("PROMPTMARKER");
		expect(atBottom).not.toContain("PROMPTMARKER");
	});

	it("clears stale content when the transcript file is deleted while open", () => {
		const file = localFile(LONG);
		const viewer = openViewer(file);
		scrollTop(viewer);
		expect(text(viewer)).toContain("PROMPTMARKER");
		removeSyncWithRetries(file);
		vi.advanceTimersByTime(250);
		expect(text(viewer)).not.toContain("PROMPTMARKER");
	});

	it("tails appended local transcript bytes without rereading the whole file", () => {
		const file = localFile(`${LONG}${userLine("tail-before", "BEFORETAIL")}`);
		const viewer = openViewer(file);
		viewer.render(80);
		const readFileSpy = vi.spyOn(fs, "readFileSync");
		fs.appendFileSync(file, userLine("tail-after", "TAILMARKER"));
		vi.advanceTimersByTime(250);
		expect(text(viewer)).toContain("TAILMARKER");
		expect(readFileSpy).not.toHaveBeenCalled();
	});

	it("anchors the tail cursor to bytes actually read so a stat/read growth race never duplicates rows", () => {
		const file = localFile(`${HEADER}${userLine("base", "BASEMARK")}`);
		// A stale stat plus a read that appends in between: the tail cursor must record
		// `data.byteLength`, not the pre-race `stat.size`, so the next poll doesn't replay it.
		const baselineStat = fs.statSync(file);
		const realStatSync = fs.statSync.bind(fs);
		const realReadFileSync = fs.readFileSync.bind(fs);
		let raceArmed = true;
		const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatOptions) => {
			if (raceArmed && String(p) === file && !opts) return baselineStat;
			return realStatSync(p as string, opts as fs.StatSyncOptions);
		}) as typeof fs.statSync);
		const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
			if (raceArmed && String(p) === file) {
				fs.appendFileSync(file, userLine("race", "RACEMARK"));
				raceArmed = false;
			}
			return realReadFileSync(p, opts as Parameters<typeof fs.readFileSync>[1]);
		}) as typeof fs.readFileSync);

		const viewer = openViewer(file);
		viewer.render(80);
		statSpy.mockRestore();
		readSpy.mockRestore();
		fs.appendFileSync(file, userLine("tail", "TAILMARK"));
		vi.advanceTimersByTime(250);
		const body = text(viewer);
		expect(body).toContain("BASEMARK");
		expect(body).toContain("TAILMARK");
		expect(body.match(/RACEMARK/g)?.length ?? 0).toBe(1);
	});

	it("reloads a rewrite that keeps the file size and mtime within a few idle polls", async () => {
		const file = localFile(`${LONG}${userLine("same", "OLDMARKER")}`);
		const original = fs.statSync(file);
		const viewer = openViewer(file);
		expect(text(viewer)).toContain("OLDMARKER");
		fs.writeFileSync(file, `${LONG}${userLine("same", "NEWMARKER")}`);
		fs.utimesSync(file, original.atime, original.mtime);
		const readFile = vi.spyOn(fs.promises, "readFile");
		vi.advanceTimersByTime(250 * 5);
		expect(readFile).toHaveBeenCalledTimes(1);
		await readFile.mock.results[0]!.value;
		await settleRemoteRefresh();
		expect(text(viewer)).toContain("NEWMARKER");
	});

	it("preserves a partial trailing line through the full rebuild so the completion lands on the next poll", () => {
		const file = localFile(`${HEADER}${userLine("a0", "FIRSTMARK")}${userLine("a1", "PARTIALMARK").trimEnd()}`);
		const viewer = openViewer(file);
		expect(text(viewer)).toContain("FIRSTMARK");
		expect(text(viewer)).not.toContain("PARTIALMARK");
		// The completing newline must surface the buffered entry, not drop it as a fragment.
		fs.appendFileSync(file, "\n");
		vi.advanceTimersByTime(250);
		expect(text(viewer)).toContain("PARTIALMARK");
	});

	it("does not let a poll throw when the file is unlinked between stat and the sentinel read", () => {
		const file = localFile(LONG);
		const realStat = fs.statSync(file);
		// The constructor's first refresh runs with real fs and populates state.
		openViewer(file);
		vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike) => {
			if (String(p) !== file) throw new Error("unexpected stat");
			return { ...realStat, size: realStat.size + 200, mtimeMs: realStat.mtimeMs + 10 };
		}) as typeof fs.statSync);
		vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike) => {
			if (String(p) !== file) throw new Error("unexpected open");
			const error = new Error("ENOENT: no such file or directory, open") as NodeJS.ErrnoException;
			error.code = "ENOENT";
			throw error;
		}) as typeof fs.openSync);
		expect(() => vi.advanceTimersByTime(250)).not.toThrow();
	});

	it("clears the remote loading placeholder after a header-only first fetch", async () => {
		const viewer = openViewer(remoteOf(async () => ({ text: HEADER, newSize: Buffer.byteLength(HEADER) })));
		await settleRemoteRefresh();
		expect(text(viewer)).toContain("No messages yet.");
	});

	it("stops polling after the host reports an oversized remote JSONL entry on the first fetch", async () => {
		const calls: number[] = [];
		const viewer = openViewer(
			remoteOf(async fromByte => {
				calls.push(fromByte);
				return { text: "", newSize: fromByte, error: OVERSIZED };
			}),
		);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(650);
		await settleRemoteRefresh();
		expect(calls.filter(offset => offset === 0).length).toBe(1);
		expect(text(viewer)).toContain("entry exceeds transcript fetch cap");
	});

	it("surfaces an oversized remote transcript error after existing rows", async () => {
		const before = `${HEADER}${userLine("a0", "BEFORE_OVERSIZED")}`;
		const beforeSize = Buffer.byteLength(before);
		const calls: number[] = [];
		const viewer = openViewer(
			remoteOf(async fromByte => {
				calls.push(fromByte);
				return fromByte === 0
					? { text: before, newSize: beforeSize }
					: { text: "", newSize: fromByte, error: OVERSIZED };
			}),
		);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(250);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(400);
		const body = text(viewer);
		expect(body).toContain("BEFORE_OVERSIZED");
		expect(body).toContain(OVERSIZED);
		expect(calls.filter(offset => offset === beforeSize).length).toBe(1);
	});

	it("drops stale rendered rows when the host transcript rotates", async () => {
		const before = `${HEADER}${userLine("a0", "BEFORE_ROTATE")}`;
		const after = `${HEADER}${userLine("a1", "AFTER_ROTATE")}`;
		const responses: AgentHubRemoteTranscript[] = [
			{ text: before, newSize: Buffer.byteLength(before) },
			// Rotated: newSize is smaller than the byte cursor we sent.
			{ text: "", newSize: 0 },
		];
		const viewer = openViewer(
			remoteOf(async fromByte => {
				const next = responses.shift();
				if (next) return next;
				expect(fromByte).toBe(0);
				return { text: after, newSize: Buffer.byteLength(after) };
			}),
		);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(250);
		await settleRemoteRefresh();
		expect(text(viewer)).toContain("AFTER_ROTATE");
		expect(text(viewer)).not.toContain("BEFORE_ROTATE");
	});
});
