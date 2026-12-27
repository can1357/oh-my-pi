/**
 * Contract: a reader of a transcript that is being written shows each line whole once it is finished, wherever in
 * the line, or in a character of it, an earlier read ended.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { loadEntriesFromFileStream } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, setBackgroundSessionWrites } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentActivityIndex } from "../../src/activity";
import { AgentTranscriptViewerModel } from "../../src/ui/overlays/panels/agent-transcript-viewer-model";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type HeldSessionWrites, holdSessionWrites } from "../helpers/held-session-write";
import { defer, hostContext, joinWelcomed, runDeferred, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";

const ANSWER = "Grüße, 世界 🌍, done";

function reply(id: string, text: string): string {
	const message = { ...createAssistantMessage(text), timestamp: 1 };
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: new Date(1).toISOString(), message })}\n`;
}

/** Places to cut the line of {@link ANSWER}: before a character, and after each byte but the last of a longer one. */
const line = Buffer.from(reply("new", ANSWER));
const cuts: Record<string, number> = {
	"between two characters": line.indexOf("done"),
	"inside a 2-byte character": line.indexOf("ü") + 1,
	"after the first byte of a 3-byte character": line.indexOf("世") + 1,
	"after the second byte of a 3-byte character": line.indexOf("世") + 2,
	"after the first byte of a 4-byte character": line.indexOf("🌍") + 1,
	"after the third byte of a 4-byte character": line.indexOf("🌍") + 3,
	"before its newline": line.length - 1,
};

let temp: TempDir;
let file: string;
beforeEach(() => {
	temp = TempDir.createSync("omp-partial-line-");
	file = temp.join("agent.jsonl");
});
afterEach(async () => {
	await runDeferred();
	temp.removeSync();
});

/** The replies a viewer shows. */
function replies(viewer: AgentTranscriptViewerModel): string[] {
	return viewer.blocks().flatMap(block => {
		if (block.kind !== "assistant") return [];
		return [block.message.content.map(part => (part.type === "text" ? part.text : "")).join("")];
	});
}

function openViewer(): AgentTranscriptViewerModel {
	const viewer = new AgentTranscriptViewerModel({
		agentId: "Agent",
		// Without the asynchronous read, so a poll has read the file when it returns.
		transcript: { ...agentTranscriptSource, fs: { ...agentTranscriptSource.fs, promises: undefined } },
		registry: { get: () => ({ kind: "sub", status: "running", sessionFile: file }) },
		terminalRows: () => 24,
		expandKeys: [],
		hubKeys: [],
		onClose: () => {},
		onHubClose: () => {},
		pollMs: 1_000_000,
	});
	defer(() => viewer.dispose());
	return viewer;
}

describe("Agent Hub transcript viewer", () => {
	for (const [name, cut] of Object.entries(cuts)) {
		it(`shows a line whole after a poll ended ${name}`, () => {
			fs.writeFileSync(file, reply("old", "before"));
			const viewer = openViewer();
			fs.appendFileSync(file, line.subarray(0, cut));
			viewer.poll();
			expect(replies(viewer)).toEqual(["before"]);
			fs.appendFileSync(file, line.subarray(cut));
			viewer.poll();
			expect(replies(viewer)).toEqual(["before", ANSWER]);
		});

		it(`shows a line whole after the first load ended ${name}`, () => {
			fs.writeFileSync(file, Buffer.concat([Buffer.from(reply("old", "before")), line.subarray(0, cut)]));
			const viewer = openViewer();
			expect(replies(viewer)).toEqual(["before"]);
			fs.appendFileSync(file, line.subarray(cut));
			viewer.poll();
			expect(replies(viewer)).toEqual(["before", ANSWER]);
		});
	}

	it("shows a line that arrives one byte per poll", () => {
		fs.writeFileSync(file, reply("old", "before"));
		const viewer = openViewer();
		for (const byte of line) {
			fs.appendFileSync(file, Buffer.of(byte));
			viewer.poll();
		}
		expect(replies(viewer)).toEqual(["before", ANSWER]);
	});

	it("loads a transcript again that was rewritten while its last line was half read", () => {
		const cut = cuts["after the first byte of a 3-byte character"]!;
		fs.writeFileSync(file, Buffer.concat([Buffer.from(reply("old", "before")), line.subarray(0, cut)]));
		const viewer = openViewer();
		fs.writeFileSync(file, reply("other", "rewritten ".repeat(200)) + reply("new", ANSWER));
		viewer.poll();
		expect(replies(viewer)).toEqual(["rewritten ".repeat(200), ANSWER]);
	});
});

describe("Agent Hub activity list", () => {
	for (const [name, cut] of Object.entries(cuts)) {
		it(`shows a line whole after a sync ended ${name}`, async () => {
			fs.writeFileSync(file, reply("old", "before"));
			const activity = new AgentActivityIndex();
			await activity.sync("Agent", file);
			fs.appendFileSync(file, line.subarray(0, cut));
			await activity.sync("Agent", file);
			fs.appendFileSync(file, line.subarray(cut));
			await activity.sync("Agent", file);
			expect(
				activity
					.query()
					.map(row => row.summary)
					.sort(),
			).toEqual([ANSWER, "before"].sort());
		});
	}
});

describe("collab host transcript reads", () => {
	beforeEach(() => installInMemoryRelay());
	afterEach(() => uninstallInMemoryRelay());

	for (const [name, cut] of Object.entries(cuts)) {
		it(`serves a line whole across a read that ended ${name}`, async () => {
			const old = reply("old", "before");
			fs.writeFileSync(file, Buffer.concat([Buffer.from(old), line.subarray(0, cut)]));
			const agentId = `Partial-${crypto.randomUUID()}`;
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id: agentId,
				displayName: agentId,
				kind: "sub",
				session: null,
				sessionFile: file,
			});
			defer(() => registry.unregister(agentId, ref));
			const host = await startHost(hostContext());
			const guest = await joinWelcomed(host.link);
			guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 0 });
			const first = await guest.expect("transcript");
			fs.appendFileSync(file, line.subarray(cut));
			guest.send({ t: "fetch-transcript", reqId: 2, agentId, fromByte: first.newSize });
			const second = await guest.expect("transcript");
			expect(first.text + second.text).toBe(old + line.toString());
			expect(second.newSize).toBe(fs.statSync(file).size);
		});
	}
});

describe.skipIf(process.platform === "win32")("a load while another line is recorded", () => {
	let daemon: IsolatedDaemon;
	let held: HeldSessionWrites | undefined;
	beforeEach(async () => {
		daemon = await IsolatedDaemon.running();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		held?.release();
		held = undefined;
		setBackgroundSessionWrites(false);
		await daemon.dispose();
	});

	const loads: Record<string, (file: string) => Promise<string>> = {
		"a streamed load": async target => {
			const loaded = await loadEntriesFromFileStream(target);
			expect(loaded.malformedRecords).toBe(0);
			return JSON.stringify(loaded.entries);
		},
		"a whole-file load": target => new FileSessionStorage().readText(target),
	};
	for (const [name, load] of Object.entries(loads)) {
		it(`has every line whole in ${name}`, async () => {
			const manager = SessionManager.create(temp.path(), temp.path(), new FileSessionStorage());
			defer(() => manager.close());
			await manager.ensureOnDisk();
			held = holdSessionWrites(temp.path());
			// The load opens the file asynchronously: a line recorded meanwhile is with the worker by then.
			const open = fsp.open;
			let opened = false;
			vi.spyOn(fsp, "open").mockImplementation(
				async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
					const handle = await open(target, flags, mode);
					if (!opened) manager.appendCustomEntry("probe", ANSWER);
					opened = true;
					return handle;
				},
			);
			expect(await load(manager.getSessionFile()!)).toContain(ANSWER);
		});
	}
});

it("shows every message whole while the append worker writes and the viewer polls", async () => {
	const daemon = await IsolatedDaemon.running();
	defer(() => daemon.dispose());
	const manager = SessionManager.create(temp.path(), temp.path(), new FileSessionStorage());
	defer(() => manager.close());
	await manager.ensureOnDisk();
	manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
	manager.appendMessage(createAssistantMessage("first"));
	file = manager.getSessionFile()!;
	const viewer = openViewer();
	setBackgroundSessionWrites(true);
	defer(() => setBackgroundSessionWrites(false));
	const sent = ["first"];
	for (let index = 0; index < 100; index++) {
		const text = `${index} ${"你好，世界".repeat(20_000)}`;
		sent.push(text);
		const size = fs.statSync(file).size;
		manager.appendMessage(createAssistantMessage(text));
		// Poll as soon as the line starts to grow, without giving up the thread: a timer comes too late on a fast disk.
		const deadline = performance.now() + 1000;
		while (fs.statSync(file).size === size && performance.now() < deadline);
		viewer.poll();
		await manager.pendingSaves();
		viewer.poll();
	}
	const shown = replies(viewer);
	const garbled = shown.filter(text => text.includes("\ufffd")).length;
	expect(garbled).toBe(0);
	expect(shown).toEqual(sent);
}, 120_000);
