import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, type AgentToolContext, agentLoop } from "@oh-my-pi/pi-agent-core";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const temporaryDirectories: string[] = [];

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(directory => removeWithRetries(directory)));
});

const block = (name: string) => [`<<<<<<< HEAD`, `${name}-ours`, "=======", `${name}-theirs`, `>>>>>>> ${name}`];

const THREE_BLOCKS = [
	"top",
	...block("a"),
	"between a and b",
	...block("b"),
	"between b and c",
	...block("c"),
	"bottom",
	"",
].join("\n");

function createSession(directory: string): ToolSession {
	return {
		cwd: directory,
		hasUI: false,
		enableLsp: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	} as unknown as ToolSession;
}

type ToolCall = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

/** Runs one agent turn per entry of `batches`, each an assistant message whose tool calls start together. */
async function runBatches(session: ToolSession, batches: ToolCall[][]): Promise<ToolResultMessage[]> {
	const mock = createMockModel({
		responses: [...batches.map(content => ({ content })), { content: ["done"] }],
	});
	const stream = agentLoop(
		[{ role: "user", content: "Resolve the conflicts", timestamp: Date.now() }],
		{ systemPrompt: [""], messages: [], tools: [new ReadTool(session), new WriteTool(session)] },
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
	for await (const _ of stream) {
		// Drain.
	}
	const messages = await stream.result();
	return messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

const text = (result: ToolResultMessage | undefined) =>
	(result?.content ?? []).map(part => (part.type === "text" ? part.text : "")).join("");

describe("conflict:// writes issued together in one message", () => {
	it("resolves every block of one file on disk, with no block re-registered under a new id", async () => {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "conflict-batch-")));
		temporaryDirectories.push(directory);
		const file = path.join(directory, "ledger.md");
		await Bun.write(file, THREE_BLOCKS);
		const session = createSession(directory);

		const write = (id: string, uri: string, content: string): ToolCall => ({
			type: "toolCall",
			id,
			name: "write",
			arguments: { path: uri, content },
		});
		const results = await runBatches(session, [
			[{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "ledger.md" } }],
			// The order the 2026-12-04 sessions used: a later block first, then an earlier one, all at once.
			[
				write("w-3", "conflict://3", "@theirs"),
				write("w-1", "conflict://1", "@ours"),
				write("w-2", "conflict://2", "@both"),
			],
		]);

		for (const id of ["w-1", "w-2", "w-3"]) {
			const result = results.find(message => message.toolCallId === id);
			expect(result?.isError).toBe(false);
			expect(text(result)).toContain("Resolved conflict #");
		}

		const onDisk = await fs.readFile(file, "utf8");
		expect(onDisk).toBe(
			["top", "a-ours", "between a and b", "b-ours", "b-theirs", "between b and c", "c-theirs", "bottom", ""].join(
				"\n",
			),
		);
		expect(session.state?.conflictHistory?.entries() ?? []).toEqual([]);

		const [reread] = await runBatches(session, [
			[{ type: "toolCall", id: "read-2", name: "read", arguments: { path: "ledger.md" } }],
		]);
		expect(text(reread)).not.toContain("unresolved conflict");
		expect(session.state?.conflictHistory?.entries() ?? []).toEqual([]);
	});
});

describe("a conflict:// write that leaves the file unchanged", () => {
	async function setupOneBlock() {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "conflict-noop-")));
		temporaryDirectories.push(directory);
		const file = path.join(directory, "f.ts");
		const original = ["top", ...block("a"), "bottom", ""].join("\n");
		await Bun.write(file, original);
		const session = createSession(directory);
		await runBatches(session, [[{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "f.ts" } }]]);
		return { session, file, original, markerBlock: block("a").join("\n") };
	}

	for (const uri of ["conflict://1", "conflict://*"]) {
		it(`fails on ${uri} instead of reporting a resolve, and keeps the block registered`, async () => {
			const { session, file, original, markerBlock } = await setupOneBlock();
			const [result] = await runBatches(session, [
				[{ type: "toolCall", id: "w-1", name: "write", arguments: { path: uri, content: markerBlock } }],
			]);
			expect(result?.isError).toBe(true);
			expect(text(result)).not.toContain("Resolved");
			expect(text(result)).toContain("unchanged");
			expect(await fs.readFile(file, "utf8")).toBe(original);
			expect(session.state?.conflictHistory?.get(1)?.absolutePath).toBe(file);
		});
	}
});
