import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, type AgentTool, type AgentToolContext, agentLoop } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import type { Message, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import type { FileTouchingTool } from "@oh-my-pi/pi-coding-agent/tools/earlier-calls";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(directory => removeWithRetries(directory)));
});

async function tempDirectory(): Promise<string> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "batch-order-")));
	temporaryDirectories.push(directory);
	return directory;
}

function createSession(directory: string): ToolSession {
	return {
		cwd: directory,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			"lsp.enabled": false,
		}),
		getClientBridge: () => undefined,
		getArtifactsDir: () => path.join(directory, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(directory, "artifacts", "test.log") }),
	} as unknown as ToolSession;
}

const slowWriteSchema = type({ path: "string", content: "string" });

/**
 * A file-writing tool that names its target like `write` does and writes `content` to `path` once `hold` resolves:
 * a call that should have waited for it but did not runs first.
 */
function slowWriter(
	directory: string,
	hold: () => Promise<void>,
): AgentTool<typeof slowWriteSchema> & FileTouchingTool {
	return {
		name: "slow_write",
		label: "Slow write",
		description: "Writes a file once held back",
		parameters: slowWriteSchema,
		approval: "write",
		touchedFiles: args => {
			const key = approvalTargetKey(directory, (args as typeof slowWriteSchema.infer).path);
			return key === undefined ? undefined : [key];
		},
		async execute(_id, params) {
			await hold();
			await Bun.write(path.join(directory, params.path), params.content);
			return { content: [{ type: "text", text: "wrote" }] };
		},
	};
}

// A real delay: it only gives a call that wrongly skips its wait time to run first. A call that waits passes
// whatever the delay, so no fake clock is needed for the correct path.
const briefly = () => Bun.sleep(200);

/**
 * Runs one assistant message holding `calls` through the real loop and the real `bash`/`write` tools plus
 * `slow_write`; returns each call's text by id. `onEnd` sees each call finish.
 */
async function runBatch(
	directory: string,
	calls: ToolCall[],
	hold: () => Promise<void> = briefly,
	onEnd?: (toolCallId: string) => void,
): Promise<Map<string, string>> {
	const session = createSession(directory);
	const mock = createMockModel({ responses: [{ content: calls }, { content: ["done"] }] });
	const stream = agentLoop(
		[{ role: "user", content: "Run the calls", timestamp: Date.now() }],
		{
			systemPrompt: [""],
			messages: [],
			tools: [new BashTool(session), new WriteTool(session), slowWriter(directory, hold)],
		},
		{
			model: mock.model,
			convertToLlm: (all: AgentMessage[]) =>
				all.filter(
					message => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
				) as Message[],
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		},
		undefined,
		mock.stream,
	);
	for await (const event of stream) {
		if (event.type === "tool_execution_end") onEnd?.(event.toolCallId);
	}
	const texts = new Map<string, string>();
	for (const message of await stream.result()) {
		if (message.role !== "toolResult") continue;
		const result = message as ToolResultMessage;
		texts.set(result.toolCallId, result.content.map(block => (block.type === "text" ? block.text : "")).join(""));
	}
	return texts;
}

const bash = (id: string, command: string): ToolCall => ({
	type: "toolCall",
	id,
	name: "bash",
	arguments: { command },
});
const write = (id: string, name: "write" | "slow_write", file: string, content: string): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: { path: file, content },
});

describe.skipIf(process.platform === "win32")("calls of one message", () => {
	it("run a bash command after an earlier write of the same message", async () => {
		const directory = await tempDirectory();
		const texts = await runBatch(directory, [
			write("write-1", "slow_write", "f.txt", "written\n"),
			bash("bash-1", "cat f.txt"),
		]);
		expect(texts.get("bash-1")).toContain("written");
	});

	it("run a write beside an earlier write to another file", async () => {
		// The earlier write finishes only once the later one has; one after the other, they would never finish.
		const directory = await tempDirectory();
		const laterDone = Promise.withResolvers<void>();
		await runBatch(
			directory,
			[write("a", "slow_write", "a.txt", "a\n"), write("b", "write", "b.txt", "b\n")],
			() => laterDone.promise,
			id => id === "b" && laterDone.resolve(),
		);
		expect(await Bun.file(path.join(directory, "a.txt")).text()).toBe("a\n");
		expect(await Bun.file(path.join(directory, "b.txt")).text()).toBe("b\n");
	});

	it("run a write after an earlier write to the same file", async () => {
		const directory = await tempDirectory();
		await runBatch(directory, [
			write("first", "slow_write", "f.txt", "first\n"),
			write("second", "write", "f.txt", "second\n"),
		]);
		expect(await Bun.file(path.join(directory, "f.txt")).text()).toBe("second\n");
	});

	it("run bash commands side by side", async () => {
		// The first command finishes only once the second has run; one after the other, it gives up after 5s.
		const directory = await tempDirectory();
		const texts = await runBatch(directory, [
			bash(
				"waiter",
				"i=0; while [ ! -e go ] && [ $i -lt 500 ]; do i=$((i + 1)); sleep 0.01; done; [ -e go ] && echo saw-go || echo gave-up",
			),
			bash("starter", "touch go"),
		]);
		expect(texts.get("waiter")).toContain("saw-go");
	});
});
