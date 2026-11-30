import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readText, sessionJsonl, userMessage } from "../helpers/ucodingagen8";

let tempDir: TempDir;
let rootSessionFile: string;
let artifactsDir: string;

function liveSession(messages: unknown[]): AgentSession {
	return { messages, sessionManager: { getArtifactsDir: () => artifactsDir } } as unknown as AgentSession;
}

function assistantText(text: string) {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 1 };
}

function yieldResult(type: string | string[] | undefined, data: unknown): unknown {
	return {
		role: "toolResult",
		toolCallId: `yield-${JSON.stringify(type)}`,
		toolName: "yield",
		content: [{ type: "text", text: "Result submitted." }],
		details: { data, status: "success", type },
		isError: false,
		timestamp: 2,
	};
}

function registerSub(id: string, parentId: string, session: AgentSession, status: "running" | "idle" = "running") {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId,
		session,
		sessionFile: path.join(artifactsDir, `${id}.jsonl`),
		status,
	});
}

async function read(url: string): Promise<string> {
	const session: ToolSession = {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => rootSessionFile,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => ({
			id: "agent-read",
			path: path.join(artifactsDir, `agent-read.log`),
		}),
		settings: Settings.isolated(),
	};
	const result = await new ReadTool(session).execute("agent-read", { path: url });
	return readText(result);
}

function reset() {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
}

describe("agent:// for agents without a published output", () => {
	beforeEach(async () => {
		reset();
		tempDir = TempDir.createSync("@omp-agent-live-");
		rootSessionFile = path.join(tempDir.path(), "session.jsonl");
		artifactsDir = rootSessionFile.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		AgentRegistry.global().register({
			id: "Main",
			displayName: "main",
			kind: "main",
			session: liveSession([]),
			sessionFile: rootSessionFile,
		});
	});

	afterEach(() => {
		reset();
		tempDir.removeSync();
	});

	it("reads a running agent with no output artifact as its status and latest text", async () => {
		registerSub("Builder", "Main", liveSession([assistantText("compiling the folder sources")]));

		const text = await read("agent://Builder");

		expect(text).toContain("Builder (running)");
		expect(text).toContain("compiling the folder sources");
	});

	it("reads a live dotted child id with no output artifact", async () => {
		registerSub("Builder", "Main", liveSession([]));
		registerSub("Builder.Child", "Builder", liveSession([assistantText("child is scanning")]));

		const text = await read("agent://Builder.Child");
		expect(text).toContain("Builder.Child (running)");
		expect(text).toContain("child is scanning");
	});

	it("shows every accepted non-terminal yield section of a running agent", async () => {
		registerSub(
			"CodeBuildFolderSources",
			"Main",
			liveSession([
				yieldResult(["code-ready"], { files: ["src/a.ts", "src/b.ts"] }),
				yieldResult(["findings"], { title: "missing export" }),
			]),
		);

		const text = await read("agent://CodeBuildFolderSources");

		expect(text).toContain("code-ready");
		expect(text).toContain('"src/b.ts"');
		expect(text).toContain("findings");
		expect(text).toContain('"missing export"');
	});

	it("reads a parked agent's progress from its retained session file", async () => {
		const transcript = path.join(artifactsDir, "Parked.jsonl");
		await Bun.write(
			transcript,
			sessionJsonl("parked", [
				{ type: "message", id: "m1", message: userMessage("go") },
				{ type: "message", id: "m2", message: yieldResult(["code-ready"], { files: ["src/parked.ts"] }) },
				{ type: "message", id: "m3", message: { ...assistantText("parked mid-run"), stopReason: "stop" } },
			]),
		);
		AgentRegistry.global().register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: transcript,
			status: "parked",
		});

		const text = await read("agent://Parked");

		expect(text).toContain("Parked (parked)");
		expect(text).toContain('"src/parked.ts"');
		expect(text).toContain("parked mid-run");
	});

	it("serves the published output over progress once <id>.md exists", async () => {
		registerSub("Builder", "Main", liveSession([assistantText("still talking")]), "idle");
		await Bun.write(path.join(artifactsDir, "Builder.md"), "final report");

		const resource = await InternalUrlRouter.instance().resolve("agent://Builder", { sessionFile: rootSessionFile });

		expect(resource.content).toBe("final report");
	});

	it("rejects JSON-path extraction until the agent publishes its output", async () => {
		registerSub("Builder", "Main", liveSession([yieldResult(["code-ready"], { files: [] })]));

		await expect(
			InternalUrlRouter.instance().resolve("agent://Builder/files", { sessionFile: rootSessionFile }),
		).rejects.toThrow(/not published yet/);
	});

	it("suggests only near ids for an unknown id instead of every output", async () => {
		for (let i = 0; i < 200; i++) await Bun.write(path.join(artifactsDir, `Unrelated${i}.md`), "x");
		registerSub("CodeBuildFolderSources", "Main", liveSession([]));

		const error = await InternalUrlRouter.instance()
			.resolve("agent://CodeBuildFolderSrcs", { sessionFile: rootSessionFile })
			.then(
				() => undefined,
				(err: unknown) => err as Error,
			);

		expect(error?.message.split("\n")[0]).toBe("Not found: CodeBuildFolderSrcs");
		expect(error?.message).toContain("CodeBuildFolderSources");
		expect(error?.message).not.toContain("Unrelated");
	});
});
