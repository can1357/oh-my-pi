/**
 * A native edit session holds the host's URL resolver, a closure over the edit tool and through it
 * the tool's whole session. The runtime roots that function for as long as the native side keeps
 * it, so a session that ended must have dropped it: otherwise every session that ever edited stays
 * in memory until the process exits.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { liveAfterGc } from "./helpers/gc";

/** Tools per case: the collector may pin the most recently dropped one (see `liveAfterGc`). */
const TOOLS = 4;

let tmp: TempDir;
let tmpDir: string;

/** A tool session and the cleanup its tools registered for its disposal. */
function createSession(): { session: ToolSession; dispose(): void } {
	const callbacks = new Set<() => void>();
	const session = {
		cwd: tmpDir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(tmpDir, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(tmpDir, "artifacts"),
		getSessionId: () => "session-a",
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
		registerDisposeCallback: (callback: () => void) => {
			callbacks.add(callback);
			return () => callbacks.delete(callback);
		},
	} as ToolSession;
	return {
		session,
		dispose: () => {
			for (const callback of callbacks) callback();
			callbacks.clear();
		},
	};
}

/** Stream a whole edit of `file` into `tool` and wait for its final preview; the call is left unexecuted. */
async function streamEdit(tool: EditTool, toolCallId: string, file: string): Promise<{ cancel(): void }> {
	const args = { path: file, old_string: "one", new_string: "two" };
	const previewed = Promise.withResolvers<void>();
	const stream = tool.openArgStream({
		toolCallId,
		toolName: "edit",
		emit: update => {
			if (update && typeof update === "object" && "streaming" in update && update.streaming === false)
				previewed.resolve();
		},
	});
	stream.push(JSON.stringify(args));
	stream.end(args);
	await previewed.promise;
	return stream;
}

/** Run `use` on `TOOLS` fresh tools, each with its own session and file, and return how many stay reachable. */
async function reachableAfter(
	use: (tool: EditTool, file: string, id: string, disposeSession: () => void) => Promise<void>,
): Promise<number> {
	const refs: WeakRef<object>[] = [];
	for (let index = 0; index < TOOLS; index++) {
		const file = path.join(tmpDir, `file-${index}.txt`);
		await Bun.write(file, "one\n");
		const { session, dispose } = createSession();
		const tool = new EditTool(session, "replace");
		await use(tool, file, `call-${index}`, dispose);
		refs.push(new WeakRef(tool));
	}
	return liveAfterGc(refs);
}

beforeEach(async () => {
	resetSettingsForTest();
	tmp = TempDir.createSync("@omp-edit-release-");
	tmpDir = tmp.path();
	await Settings.init({ inMemory: true, cwd: tmpDir });
});

afterEach(async () => {
	resetSettingsForTest();
	await tmp.remove();
});

describe("EditTool releases its native sessions", () => {
	it("after a streamed edit is applied", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			await streamEdit(tool, id, file);
			const result = await tool.execute(id, { path: file, old_string: "one", new_string: "two" });
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(file).text()).toBe("two\n");
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("after a streamed edit is cancelled", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			const stream = await streamEdit(tool, id, file);
			stream.cancel();
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("when its session is disposed with a streamed edit that never ran", async () => {
		const live = await reachableAfter(async (tool, file, id, disposeSession) => {
			await streamEdit(tool, id, file);
			disposeSession();
		});
		expect(live).toBeLessThanOrEqual(1);
	});
});
