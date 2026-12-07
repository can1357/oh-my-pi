import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { hashlineFileHash } from "@oh-my-pi/pi-natives";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type EditMode, EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { type EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

interface SessionOptions {
	bridge?: ClientBridge;
	planMode?: PlanModeState;
}

function createSession(cwd: string, options: SessionOptions = {}): ToolSession {
	const getArtifactsDir = () => path.join(cwd, "artifacts");
	const getSessionId = () => "session-a";
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir,
		getSessionId,
		localProtocolOptions: { getArtifactsDir, getSessionId },
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
		getClientBridge: options.bridge ? () => options.bridge : undefined,
		getPlanModeState: options.planMode ? () => options.planMode : undefined,
	} as ToolSession;
}

function makeBridge(reformat = false) {
	const bridge: ClientBridge = {
		capabilities: { writeTextFile: true },
		writeTextFile: async ({ path: target, content }) => {
			await Bun.write(target, reformat ? content.replace(/^ {4}/gm, "\t") : content);
		},
	};
	return { bridge, spy: spyOn(bridge, "writeTextFile") };
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

let tmp: TempDir;

beforeEach(async () => {
	resetSettingsForTest();
	tmp = TempDir.createSync("@omp-acp-edit-");
	await Settings.init({ inMemory: true, cwd: tmp.path() });
});

afterEach(async () => {
	resetSettingsForTest();
	await tmp.remove();
});

async function edit(
	mode: EditMode,
	file: string,
	original: string,
	args: Record<string, unknown>,
	bridge?: ClientBridge,
) {
	const target = tmp.join(file);
	await Bun.write(target, original);
	const result = await new EditTool(createSession(tmp.path(), { bridge }), mode).execute(mode, args as never);
	return { result, target, newText: (result.details as EditToolDetails).newText, text: resultText(result) };
}

describe("EditTool ACP write routing", () => {
	it.each<[EditMode, Record<string, unknown>, string]>([
		["replace", { path: "f.txt", old_string: "a", new_string: "b" }, "b\n"],
		["patch", { path: "f.txt", edits: [{ op: "update", diff: "@@\n-a\n+b" }] }, "b\n"],
	])("routes %s writes through the ACP bridge", async (mode, args, expected) => {
		const { bridge, spy } = makeBridge();
		const { result, target, newText } = await edit(mode, "f.txt", "a\n", args, bridge);
		expect(result.isError).not.toBe(true);
		expect(spy.mock.calls).toEqual([[{ path: target, content: expected }]]);
		expect(newText).toBe(expected);
	});

	it("fails a bridged write the client never persisted", async () => {
		const bridge: ClientBridge = { capabilities: { writeTextFile: true }, writeTextFile: async () => undefined };
		const args = { path: "f.txt", old_string: "old", new_string: "new" };
		const { result, target, text } = await edit("replace", "f.txt", "old\n", args, bridge);
		expect(result.isError).toBe(true);
		expect(text).toContain("file content did not change on disk");
		expect(await Bun.file(target).text()).toBe("old\n");
	});

	it("keeps local plan writes off the ACP bridge", async () => {
		const planUrl = "local://PLAN.md";
		const { bridge, spy } = makeBridge();
		const session = createSession(tmp.path(), {
			bridge,
			planMode: { enabled: true, planFilePath: planUrl, workflow: "parallel", reentry: false },
		});
		const target = resolveLocalUrlToPath(planUrl, session.localProtocolOptions!);
		await Bun.write(target, "old plan\n");
		const result = await new EditTool(session, "replace").execute("plan", {
			path: planUrl,
			old_string: "old plan",
			new_string: "new plan",
		});
		expect(result.isError).not.toBe(true);
		expect(spy).not.toHaveBeenCalled();
		expect(await Bun.file(target).text()).toBe("new plan\n");
	});

	it("reports ACP formatting drift and returns the persisted bytes and tag", async () => {
		const original = "function f() {\n    return 1;\n}\n";
		const input = `[drift.ts#${hashlineFileHash(original)}]\nPUT 2-2:\n+    return 2;`;
		const { result, target, newText, text } = await edit(
			"hashline",
			"drift.ts",
			original,
			{ input },
			makeBridge(true).bridge,
		);
		const persisted = await Bun.file(target).text();
		expect(result.isError).not.toBe(true);
		expect(persisted).toBe("function f() {\n\treturn 2;\n}\n");
		expect(newText).toBe(persisted);
		expect(text).toContain("Warnings:");
		expect(text).toMatch(/reformatted on write/);
		expect(text).toContain("2:\treturn 2;");
		expect(text).not.toContain("    return 2;");
		expect(text).toContain(`#${hashlineFileHash(persisted)}]`);
	});

	it("does not report drift for a byte-perfect hashline bridge write", async () => {
		const original = "hello\nworld\n";
		const input = `[exact.txt#${hashlineFileHash(original)}]\nPUT 2-2:\n+earth`;
		const { result, newText, text } = await edit("hashline", "exact.txt", original, { input }, makeBridge().bridge);
		expect(result.isError).not.toBe(true);
		expect(text).not.toMatch(/reformatted on write/);
		expect(newText).toBe("hello\nearth\n");
	});
});
