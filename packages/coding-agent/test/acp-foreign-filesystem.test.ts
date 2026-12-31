import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";

let root: TempDir;
let cwd: string;

beforeEach(async () => {
	root = await TempDir.create("omp-acp-foreign-");
	cwd = root.join("omp");
	await fs.mkdir(cwd);
	await fs.mkdir(root.join("editor"));
});
afterEach(() => root.remove());

/** An editor serving `disk`, asked for paths in omp's `cwd` as an ACP client is. */
function connect(disk: string) {
	const updates: SessionNotification[] = [];
	const local = (file: string) => path.join(disk, path.relative(cwd, file));
	const connection = {
		readTextFile: async (params: { path: string }) => ({ content: await Bun.file(local(params.path)).text() }),
		writeTextFile: async (params: { path: string; content: string }) => {
			await Bun.write(local(params.path), params.content);
		},
		sessionUpdate: async (update: SessionNotification) => {
			updates.push(update);
		},
	} as unknown as AgentSideConnection;
	const bridge = createAcpClientBridge(
		connection,
		"s",
		{ fs: { readTextFile: true, writeTextFile: true } },
		() => cwd,
	);
	const session = {
		cwd,
		hasUI: false,
		enableLsp: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getClientBridge: () => bridge,
	} as unknown as ToolSession;
	return { updates, session };
}

describe("ACP editor file access", () => {
	it("keeps reads and writes on omp's disk when the editor is on another machine, and says so once", async () => {
		const editor = root.join("editor");
		// Both machines hold a checkout at the same path, so nothing but the probe tells them apart.
		await Bun.write(path.join(cwd, "a.txt"), "omp's copy\n");
		await Bun.write(path.join(editor, "a.txt"), "editor's copy\n");
		const { session, updates } = connect(editor);

		const read = await new ReadTool(session).execute("r", { path: path.join(cwd, "a.txt") });
		expect(JSON.stringify(read.content)).toContain("omp's copy");
		await new WriteTool(session).execute("w", { path: path.join(cwd, "new.txt"), content: "hi\n" });

		expect(await Bun.file(path.join(cwd, "new.txt")).text()).toBe("hi\n");
		expect((await fs.readdir(editor)).sort()).toEqual(["a.txt"]);
		expect((await fs.readdir(cwd)).sort()).toEqual(["a.txt", "new.txt"]);
		expect(updates).toHaveLength(1);
		expect(updates[0]?.update).toMatchObject({
			sessionUpdate: "agent_message_chunk",
			_meta: { notice: "warning" },
			content: { type: "text", text: expect.stringContaining("Your editor can't see") },
		});
	});

	it("still goes through an editor that shares omp's disk, leaving no probe file", async () => {
		const { session, updates } = connect(cwd);
		const bridge = session.getClientBridge!()!;
		let written: string | undefined;
		const write = bridge.writeTextFile!;
		bridge.writeTextFile = async params => {
			written = params.path;
			await write(params);
		};
		await new WriteTool(session).execute("w", { path: path.join(cwd, "new.txt"), content: "hi\n" });
		expect(written).toBe(path.join(cwd, "new.txt"));
		expect(await fs.readdir(cwd)).toEqual(["new.txt"]);
		expect(updates).toEqual([]);
	});
});
