import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { hashlineFileHash } from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

const FILE_CONTENT = "bridge write content\n";

interface SessionOptions {
	bridge?: ClientBridge;
	planMode?: PlanModeState;
}

function createSession(cwd: string, options: SessionOptions = {}): ToolSession {
	const getArtifactsDir = () => path.join(cwd, "artifacts");
	const getSessionId = () => "session-a";
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir,
		getSessionId,
		localProtocolOptions: { getArtifactsDir, getSessionId },
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		getClientBridge: options.bridge ? () => options.bridge : undefined,
		getPlanModeState: options.planMode ? () => options.planMode : undefined,
		settings: Settings.isolated({ "edit.mode": "hashline" }),
	});
}

describe("write tool ACP fs routing", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "write-acp-fs-test-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	it("routes plain text writes through the bridge and does not call Bun.write", async () => {
		const filePath = path.join(tmpDir, "output.txt");

		const bridge: ClientBridge = {
			capabilities: { writeTextFile: true },
			writeTextFile: async () => undefined,
		};

		const bridgeSpy = spyOn(bridge, "writeTextFile");
		const bunWriteSpy = spyOn(Bun, "write");

		try {
			const session = createSession(tmpDir, { bridge });
			const tool = new WriteTool(session);

			await tool.execute("call-1", { path: filePath, content: FILE_CONTENT });

			// Bridge was called with the exact path and content
			expect(bridgeSpy).toHaveBeenCalledTimes(1);
			expect(bridgeSpy).toHaveBeenCalledWith({ path: filePath, content: FILE_CONTENT });
			// Disk write must not have been called — bridge is the destination
			expect(bunWriteSpy).not.toHaveBeenCalled();
		} finally {
			bunWriteSpy.mockRestore();
		}
	});

	it("keys the returned snapshot header on bridge-transformed disk content", async () => {
		const filePath = path.join(tmpDir, "formatted.ts");
		const requested = "function f() {\n    return 1;\n}\n";
		const persisted = "function f() {\n\treturn 1;\n}\n";
		const bridge: ClientBridge = {
			capabilities: { writeTextFile: true },
			writeTextFile: async ({ path: target, content }) => {
				await Bun.write(target, content.replace(/^ {4}/gm, "\t"));
			},
		};
		const session = createSession(tmpDir, { bridge });

		const result = await new WriteTool(session).execute("call-drift", { path: filePath, content: requested });
		const text = resultText(result);

		expect(await Bun.file(filePath).text()).toBe(persisted);
		expect(text).toContain(`[formatted.ts#${hashlineFileHash(persisted)}]`);
		expect(text).not.toContain(`[formatted.ts#${hashlineFileHash(requested)}]`);
		expect(text).toMatch(/reformatted on write/);
		expect(text).toContain("read it again before anchoring further edits");
	});

	it("reports no reformatting for a byte-perfect bridge write", async () => {
		const filePath = path.join(tmpDir, "exact.ts");
		const bridge: ClientBridge = {
			capabilities: { writeTextFile: true },
			writeTextFile: async ({ path: target, content }) => {
				await Bun.write(target, content);
			},
		};
		const session = createSession(tmpDir, { bridge });

		const result = await new WriteTool(session).execute("call-exact", { path: filePath, content: FILE_CONTENT });
		const text = resultText(result);

		expect(await Bun.file(filePath).text()).toBe(FILE_CONTENT);
		expect(text).not.toMatch(/reformatted on write/);
	});

	it("emits a progress snapshot before filesystem writes complete", async () => {
		const filePath = path.join(tmpDir, "progress.txt");
		const session = createSession(tmpDir);
		const tool = new WriteTool(session);
		const updates: AgentToolResult[] = [];

		const result = await tool.execute(
			"call-progress",
			{ path: filePath, content: FILE_CONTENT },
			undefined,
			update => {
				updates.push(update);
			},
		);

		expect(updates).toHaveLength(1);
		expect(updates[0]?.content).toEqual([
			{ type: "text", text: `Writing ${FILE_CONTENT.length} bytes to progress.txt...` },
		]);
		expect(updates[0]?.details).toEqual({ resolvedPath: filePath });
		expect(resultText(result)).toContain(`Successfully wrote ${FILE_CONTENT.length} bytes to progress.txt`);
	});

	it.each([
		["local://PLAN.md", "local://PLAN.md"],
		["[local://scratch.md#ABCD]", "local://scratch.md"],
	])("writes %s locally without using the ACP bridge", async (target, localUrl) => {
		const bridge: ClientBridge = {
			capabilities: { writeTextFile: true },
			writeTextFile: async () => {
				throw new Error("local writes must not use the bridge");
			},
		};
		const write = spyOn(bridge, "writeTextFile");
		const session = createSession(tmpDir, {
			bridge,
			planMode: { enabled: true, planFilePath: "local://PLAN.md", workflow: "parallel", reentry: false },
		});
		await new WriteTool(session).execute("write", { path: target, content: FILE_CONTENT });
		expect(write).not.toHaveBeenCalled();
		expect(await Bun.file(resolveLocalUrlToPath(localUrl, session.localProtocolOptions!)).text()).toBe(FILE_CONTENT);
	});

	it("rejects read-only internal URLs without creating scheme-looking paths on disk", async () => {
		const targetPath = "memory://root/memory_summary.md";
		const leakedPath = path.join(tmpDir, "memory:/root/memory_summary.md");
		const session = createSession(tmpDir);
		const tool = new WriteTool(session);

		let rejection: unknown;
		try {
			await tool.execute("call-memory", { path: targetPath, content: "memory summary\n" });
		} catch (error) {
			rejection = error;
		}

		expect(await Bun.file(leakedPath).exists()).toBe(false);
		if (!(rejection instanceof Error)) throw new Error("Expected memory:// write to reject");
		expect(rejection.message).toContain("memory:// URLs are read-only for write");
	});
});
