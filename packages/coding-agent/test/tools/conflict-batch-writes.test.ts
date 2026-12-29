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
import { toolSession } from "../helpers/ucodingagen7";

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
	return toolSession(directory, {
		enableLsp: false,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "edit.mode": "hashline" }),
	});
}

type ToolCall = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

/** Runs one agent turn per entry of `batches`, each an assistant message whose tool calls start together. */
async function runBatches(
	session: ToolSession,
	batches: ToolCall[][],
	onEnd?: (toolCallId: string) => void,
): Promise<ToolResultMessage[]> {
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
	for await (const event of stream) {
		if (event.type === "tool_execution_end") onEnd?.(event.toolCallId);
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

	it("orders a conflict:// read after an earlier conflict:// write to the same block or file", async () => {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "conflict-batch-rw-")));
		temporaryDirectories.push(directory);
		const file = path.join(directory, "ledger.md");
		await Bun.write(file, THREE_BLOCKS);
		const session = createSession(directory);

		const finished: string[] = [];
		const results = await runBatches(
			session,
			[
				[{ type: "toolCall", id: "read-0", name: "read", arguments: { path: "ledger.md" } }],
				[
					{ type: "toolCall", id: "w-1", name: "write", arguments: { path: "conflict://1", content: "@ours" } },
					{ type: "toolCall", id: "r-1", name: "read", arguments: { path: "conflict://1" } },
					{ type: "toolCall", id: "r-1-ours", name: "read", arguments: { path: "conflict://1/ours" } },
					{ type: "toolCall", id: "r-2", name: "read", arguments: { path: "conflict://2" } },
				],
			],
			id => finished.push(id),
		);

		const w1 = results.find(message => message.toolCallId === "w-1");
		const r1 = results.find(message => message.toolCallId === "r-1");
		const r1Ours = results.find(message => message.toolCallId === "r-1-ours");
		const r2 = results.find(message => message.toolCallId === "r-2");
		expect(w1?.isError).toBe(false);
		expect(r1?.isError).toBe(true);
		expect(text(r1)).toContain("Conflict #1 not found");
		expect(r1Ours?.isError).toBe(true);
		expect(text(r1Ours)).toContain("Conflict #1 not found");
		expect(r2?.isError).toBe(false);
		expect(text(r2)).toContain("b-ours");
		// Resolving block #1 (lines 2-6 -> 1 line) shifts block #2 from lines 8-12 up to lines 4-8.
		expect(text(r2)).toMatch(/^4(?:#[A-Z0-9]{2})?:<<<<<<< HEAD/m);
		expect(finished.indexOf("w-1")).toBeLessThan(finished.indexOf("r-1"));
		expect(finished.indexOf("w-1")).toBeLessThan(finished.indexOf("r-1-ours"));
		expect(finished.indexOf("w-1")).toBeLessThan(finished.indexOf("r-2"));
	});

	it("orders a conflict:// read after an earlier write to its backing file", async () => {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "conflict-batch-file-rw-")));
		temporaryDirectories.push(directory);
		const file = path.join(directory, "ledger.md");
		await Bun.write(file, THREE_BLOCKS);
		const session = createSession(directory);

		const finished: string[] = [];
		const results = await runBatches(
			session,
			[
				[{ type: "toolCall", id: "read-0", name: "read", arguments: { path: "ledger.md" } }],
				[
					{
						type: "toolCall",
						id: "w-file",
						name: "write",
						arguments: { path: "ledger.md", content: "resolved\n" },
					},
					{ type: "toolCall", id: "r-1", name: "read", arguments: { path: "conflict://1" } },
				],
			],
			id => finished.push(id),
		);

		const wFile = results.find(message => message.toolCallId === "w-file");
		const r1 = results.find(message => message.toolCallId === "r-1");
		expect(wFile?.isError).toBe(false);
		expect(r1?.isError).toBe(true);
		expect(text(r1)).toContain("Conflict #1 not found");
		expect(finished.indexOf("w-file")).toBeLessThan(finished.indexOf("r-1"));
	});

	it("orders a conflict:// write after an earlier conflict:// read of the same block", async () => {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "conflict-batch-wr-")));
		temporaryDirectories.push(directory);
		const file = path.join(directory, "ledger.md");
		await Bun.write(file, THREE_BLOCKS);
		const session = createSession(directory);

		const finished: string[] = [];
		const results = await runBatches(
			session,
			[
				[{ type: "toolCall", id: "read-0", name: "read", arguments: { path: "ledger.md" } }],
				[
					{ type: "toolCall", id: "r-1", name: "read", arguments: { path: "conflict://1" } },
					{ type: "toolCall", id: "w-1", name: "write", arguments: { path: "conflict://1", content: "@ours" } },
				],
			],
			id => finished.push(id),
		);

		const r1 = results.find(message => message.toolCallId === "r-1");
		const w1 = results.find(message => message.toolCallId === "w-1");
		expect(r1?.isError).toBe(false);
		expect(text(r1)).toContain("a-ours");
		expect(text(r1)).toContain("a-theirs");
		expect(w1?.isError).toBe(false);
		expect(text(w1)).toContain("Resolved conflict #1");
		expect(finished.indexOf("r-1")).toBeLessThan(finished.indexOf("w-1"));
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
