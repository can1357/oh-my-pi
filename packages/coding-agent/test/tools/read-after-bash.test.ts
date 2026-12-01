import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentEvent,
	type AgentMessage,
	type AgentToolContext,
	agentLoop,
	type ToolCallContext,
} from "@oh-my-pi/pi-agent-core";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(directory => removeWithRetries(directory)));
});

async function tempDirectory(): Promise<string> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-after-bash-")));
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
			"fetch.enabled": true,
		}),
		getClientBridge: () => undefined,
		getArtifactsDir: () => path.join(directory, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(directory, "artifacts", "test.log") }),
	} as unknown as ToolSession;
}

/**
 * One assistant message: `bash`, then `read readPath`. The bash command runs
 * `change` only once the read has returned (the test creates `go` when it sees
 * the read end), so a read that does not wait for bash always sees the file
 * before the change. A read that waits never returns first; bash then stops
 * waiting after half a second.
 */
async function bashThenRead(directory: string, change: string, readPath: string) {
	const session = createSession(directory);
	const command = `i=0; while [ "$i" -lt 50 ]; do [ -e go ] && break; i=$((i + 1)); sleep 0.01; done; ${change}`;
	const mock = createMockModel({
		responses: [
			{
				content: [
					{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command } },
					{ type: "toolCall", id: "read-1", name: "read", arguments: { path: readPath } },
				],
			},
			{ content: ["done"] },
		],
	});
	const events: AgentEvent[] = [];
	const stream = agentLoop(
		[{ role: "user", content: "Run the command, then read", timestamp: Date.now() }],
		{ systemPrompt: [""], messages: [], tools: [new BashTool(session), new ReadTool(session)] },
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
		events.push(event);
		if (event.type === "tool_execution_end" && event.toolCallId === "read-1") {
			await Bun.write(path.join(directory, "go"), "");
		}
	}
	const messages = await stream.result();
	const result = (id: string) =>
		messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
		);
	const bash = result("bash-1");
	if (!bash || bash.isError) throw new Error(`Bash did not succeed: ${JSON.stringify(bash?.content)}`);
	const read = result("read-1");
	if (!read) throw new Error("no read result");
	const text = read.content.map(block => (block.type === "text" ? block.text : "")).join("");
	/** Index of the `phase` event of tool call `id`. */
	const at = (phase: "start" | "end", id: string) =>
		events.findIndex(
			event => event.type === `tool_execution_${phase}` && "toolCallId" in event && event.toolCallId === id,
		);
	return { text, isError: read.isError, at };
}

describe.skipIf(process.platform === "win32")("a read after a bash call in the same message", () => {
	it("returns the file as the bash command left it, starting while bash runs", async () => {
		const directory = await tempDirectory();
		await Bun.write(path.join(directory, "f"), "old\n");
		const { text, at } = await bashThenRead(directory, "echo new > f", "f");
		expect(text).toContain("new");
		expect(text).not.toContain("old");
		expect(at("start", "read-1")).toBeGreaterThanOrEqual(0);
		expect(at("start", "read-1")).toBeLessThan(at("end", "bash-1"));
	});

	it("returns a file the bash command created instead of a not-found error", async () => {
		const { text, isError } = await bashThenRead(await tempDirectory(), "echo created > f", "f");
		expect(isError).toBe(false);
		expect(text).toContain("created");
	});

	it("fetches a web URL without waiting for bash, but splits off a local file of the same `;` list to wait for it", async () => {
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				requests++;
				return new Response("page body", { headers: { "content-type": "text/plain" } });
			},
		});
		try {
			const url = `http://127.0.0.1:${server.port}`;
			const alone = await bashThenRead(await tempDirectory(), "true", `${url}/x`);
			expect(alone.text).toContain("page body");
			expect(requests).toBe(1);
			expect(alone.at("end", "read-1")).toBeLessThan(alone.at("end", "bash-1"));

			const mixed = await bashThenRead(
				await tempDirectory(),
				"echo written-by-bash > generated.txt",
				`${url}/page;generated.txt`,
			);
			expect(mixed.text).toContain("page body");
			expect(mixed.text).toContain("written-by-bash");
		} finally {
			server.stop(true);
		}
	});
});

describe("a read beside an earlier writing call", () => {
	it("stops waiting for that call when the read is aborted", async () => {
		const directory = await tempDirectory();
		await Bun.write(path.join(directory, "f"), "old\n");
		const controller = new AbortController();
		const { promise: neverSettles } = Promise.withResolvers<void>();
		const toolCall: ToolCallContext = {
			batchId: "b",
			index: 1,
			total: 2,
			toolCalls: [],
			earlierEffectsSettled: neverSettles,
		};

		const read = new ReadTool(createSession(directory)).execute(
			"read-1",
			{ path: "f" },
			controller.signal,
			undefined,
			{
				toolCall,
			} as AgentToolContext,
		);
		controller.abort();

		// A read that ignored its signal would wait for the call forever; the
		// abort rejects it instead of returning a read it did not check.
		await expect(read).rejects.toThrow(/^Aborted/);
	});
});
