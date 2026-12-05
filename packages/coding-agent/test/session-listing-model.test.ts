import { describe, expect, it } from "bun:test";
import { listSessions, readFamilyTree } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const SESSION_DIR = "/sessions/project";

const assistant = (provider: string, model: string, stopReason = "stop"): string =>
	JSON.stringify({
		type: "message",
		message: { role: "assistant", provider, model, stopReason, content: [{ type: "text", text: "ok" }] },
	});

/** The newest reply of an assistant whose provider/model went unrecorded. */
const anonymousAssistant = (stopReason = "stop"): string =>
	JSON.stringify({
		type: "message",
		message: { role: "assistant", stopReason, content: [{ type: "text", text: "ok" }] },
	});

const header = (id: string): string =>
	JSON.stringify({ type: "session", id, cwd: "/repo", timestamp: "2026-06-27T00:00:00.000Z" });

/** A session's rows, by id. */
async function scan(
	...files: [name: string, lines: string[]][]
): Promise<Record<string, { model?: string; status?: string }>> {
	const storage = new MemorySessionStorage();
	for (const [name, lines] of files) storage.writeTextSync(`${SESSION_DIR}/${name}.jsonl`, lines.join("\n") + "\n");
	return Object.fromEntries((await listSessions(SESSION_DIR, storage)).map(session => [session.id, session]));
}

describe("session listing model", () => {
	it("merges a family into its conversation tree, splits snapped to their turn and copies sharing a leaf", async () => {
		const storage = new MemorySessionStorage();
		const entry = (
			id: string,
			parentId: string | null,
			role: "user" | "assistant" | "toolResult",
			text: string,
			stopReason = "stop",
		): string =>
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: "2026-06-27T00:00:00.000Z",
				message:
					role === "user"
						? { role, content: text, timestamp: 0 }
						: role === "toolResult"
							? { role, toolCallId: "t", toolName: "read", content: [{ type: "text", text }], timestamp: 0 }
							: { role, content: [{ type: "text", text }], stopReason, timestamp: 0 },
			});
		const write = (name: string, lines: string[]): string => {
			storage.writeTextSync(`${SESSION_DIR}/${name}.jsonl`, `${[header(name), ...lines].join("\n")}\n`);
			return `${SESSION_DIR}/${name}.jsonl`;
		};
		const start = [entry("u1", null, "user", "start"), entry("a1", "u1", "assistant", "ok")];
		// The second turn reads a file (a tool step) before its final reply.
		const turn = [
			entry("u2", "a1", "user", "first\ntry"),
			entry("a2", "u2", "assistant", "reading", "toolUse"),
			entry("t2", "a2", "toolResult", "file"),
			entry("a2b", "t2", "assistant", "done"),
		];
		const base = write("base", [
			...start,
			...turn,
			entry("u3", "a2b", "user", "next"),
			entry("a3", "u3", "assistant", "ok"),
		]);
		// Rewound to the turn's reply and asked something else; `copy` holds the same conversation.
		const rewound = [...start, ...turn, entry("u4", "a2b", "user", "other"), entry("a4", "u4", "assistant", "ok")];
		const rewoundPath = write("rewound", rewound);
		const copyPath = write("copy", rewound);
		// Rewound into the tool step: it branches mid-turn, inside the same turn as the rewind above.
		const midTurn = write("mid", [
			...start,
			...turn.slice(0, 2),
			entry("t5", "a2", "toolResult", "other file"),
			entry("a5", "t5", "assistant", "read the other file"),
		]);
		// Retried the second prompt: same prompt, a new reply.
		const retried = write("retried", [...start, turn[0]!, entry("a6", "u2", "assistant", "redo")]);
		// Edited the second prompt: it splits after the first turn.
		const edited = write("edited", [
			...start,
			entry("u7", "a1", "user", "edited try"),
			entry("a7", "u7", "assistant", "ok"),
		]);

		const tree = await readFamilyTree([base, rewoundPath, copyPath, midTurn, retried, edited], storage);
		// A regression lists each session on its own, splits a turn into several splits, or names a branch by a
		// prompt it only copied.
		expect(tree).toMatchObject({
			kind: "split",
			prompt: "start",
			children: [
				{
					kind: "split",
					prompt: "first try",
					children: [
						{ kind: "leaf", keys: [base], first: "next", midTurn: false },
						{ kind: "leaf", keys: [rewoundPath, copyPath], first: "other", midTurn: false },
						{ kind: "leaf", keys: [midTurn], ownReply: "read the other file", midTurn: true },
						{ kind: "leaf", keys: [retried], ownReply: "redo", lastPrompt: "first try", midTurn: false },
					],
				},
				{ kind: "leaf", keys: [edited], first: "edited try" },
			],
		});
		// The retry sent no prompt of its own: it goes by its reply, never the prompt it copied.
		const turnSplit = tree?.kind === "split" ? tree.children[0] : undefined;
		expect(turnSplit?.kind === "split" ? turnSplit.children[3] : undefined).not.toHaveProperty("first");
	});

	it("parts a fork that went back to the start from the family before any prompt", async () => {
		const storage = new MemorySessionStorage();
		const message = (id: string, parentId: string | null, role: "user" | "assistant", text: string): string =>
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: "2026-06-27T00:00:00.000Z",
				message:
					role === "user"
						? { role, content: text, timestamp: 0 }
						: { role, content: [{ type: "text", text }], stopReason: "stop", timestamp: 0 },
			});
		const write = (name: string, lines: string[]): string => {
			storage.writeTextSync(`${SESSION_DIR}/${name}.jsonl`, `${[header(name), ...lines].join("\n")}\n`);
			return `${SESSION_DIR}/${name}.jsonl`;
		};
		const start = [message("u1", null, "user", "start"), message("a1", "u1", "assistant", "ok")];
		const base = write("base", [
			...start,
			message("u2", "a1", "user", "one"),
			message("a2", "u2", "assistant", "ok"),
		]);
		const other = write("other", [
			...start,
			message("u3", "a1", "user", "two"),
			message("a3", "u3", "assistant", "ok"),
		]);
		// Rewound to before the first prompt: it shares no entry with the others.
		const restart = write("restart", [
			message("u9", null, "user", "begin again"),
			message("a9", "u9", "assistant", "ok"),
		]);
		const empty = write("empty", []);
		const tree = await readFamilyTree([base, other, restart, empty], storage);
		// A regression files the restart under “after start”, a prompt it never saw.
		// (`empty` went back before the first entry and sent nothing: a leaf of its own, not a missing member.)
		expect(tree).toMatchObject({
			kind: "split",
			children: [
				{ kind: "split", prompt: "start" },
				{ kind: "leaf", keys: [restart], first: "begin again" },
				{ kind: "leaf", keys: [empty] },
			],
		});
		expect(tree).not.toHaveProperty("prompt");
	});

	it("gives a leaf ending on a pending prompt no reply, not the turn's before it", async () => {
		const storage = new MemorySessionStorage();
		const message = (id: string, parentId: string | null, role: "user" | "assistant", text: string): string =>
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: "2026-06-27T00:00:00.000Z",
				message:
					role === "user"
						? { role, content: text, timestamp: 0 }
						: { role, content: [{ type: "text", text }], stopReason: "stop", timestamp: 0 },
			});
		const write = (name: string, lines: string[]): string => {
			storage.writeTextSync(`${SESSION_DIR}/${name}.jsonl`, `${[header(name), ...lines].join("\n")}\n`);
			return `${SESSION_DIR}/${name}.jsonl`;
		};
		const start = [message("u1", null, "user", "start"), message("a1", "u1", "assistant", "first answer")];
		const answered = write("answered", [
			...start,
			message("u2", "a1", "user", "one"),
			message("a2", "u2", "assistant", "two"),
		]);
		const pending = write("pending", [...start, message("u3", "a1", "user", "still waiting")]);
		const tree = await readFamilyTree([answered, pending], storage);
		// A regression pairs “still waiting” with “first answer”, the reply to the prompt before it.
		const leaf =
			tree?.kind === "split"
				? tree.children.find(child => child.kind === "leaf" && child.keys[0] === pending)
				: undefined;
		expect(leaf).toMatchObject({ lastPrompt: "still waiting" });
		expect(leaf).not.toHaveProperty("reply");
	});

	it("names the last assistant reply's provider/model, not a later switch or a trailing prompt", async () => {
		const sessions = await scan([
			"pending",
			[
				header("pending"),
				JSON.stringify({ type: "message", message: { role: "user", content: "first" } }),
				assistant("anthropic", "claude-sonnet-4-5"),
				JSON.stringify({ type: "model_change", model: "openai/gpt-5.2" }),
				JSON.stringify({ type: "message", message: { role: "user", content: "go on" } }),
			],
		]);
		// A regression names the later model_change entry's model, or none, for a session waiting on the user.
		expect(sessions.pending).toMatchObject({ model: "anthropic/claude-sonnet-4-5", status: "pending" });
	});

	it("follows the model across replies and leaves it unset for a session that never replied", async () => {
		const sessions = await scan(
			[
				"switched",
				[
					header("switched"),
					assistant("anthropic", "claude-sonnet-4-5"),
					JSON.stringify({ type: "model_change", model: "openai/gpt-5.2" }),
					assistant("openai", "gpt-5.2", "error"),
				],
			],
			[
				"unanswered",
				[header("unanswered"), JSON.stringify({ type: "message", message: { role: "user", content: "hi" } })],
			],
		);
		// A regression shows a session's first model, or a model for a 0-turn stub, in `/resume`.
		expect(sessions.switched).toMatchObject({ model: "openai/gpt-5.2", status: "error" });
		expect(sessions.unanswered).not.toHaveProperty("model");
	});

	it("excerpts the last prompt and its text reply past tool calls, and no reply for a pending prompt", async () => {
		const toolTurn = JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
			},
		});
		const sessions = await scan(
			[
				"answered",
				[
					header("answered"),
					JSON.stringify({ type: "message", message: { role: "user", content: "old prompt" } }),
					assistant("anthropic", "claude"),
					JSON.stringify({ type: "message", message: { role: "user", content: "add\ntests" } }),
					toolTurn,
					JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "t1", content: "x" } }),
					JSON.stringify({
						type: "message",
						message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Added three" }] },
					}),
				],
			],
			[
				"waiting",
				[
					header("waiting"),
					JSON.stringify({ type: "message", message: { role: "user", content: "first" } }),
					assistant("anthropic", "claude"),
					JSON.stringify({ type: "message", message: { role: "user", content: "second" } }),
				],
			],
			[
				"malformed",
				[
					header("malformed"),
					JSON.stringify({ type: "message", message: { role: "user", content: "kept" } }),
					JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [null] } }),
					JSON.stringify({ type: "message", message: { role: "user", content: { text: "odd" } } }),
				],
			],
		);
		// A regression leaves sibling branches with the same title indistinguishable in `/resume`,
		// or pairs a pending prompt with the previous turn's reply.
		expect(sessions.answered).toMatchObject({ lastPrompt: "add tests", lastReply: "Added three" });
		expect(sessions.waiting).toMatchObject({ lastPrompt: "second" });
		expect(sessions.waiting).not.toHaveProperty("lastReply");
		// Malformed content drops only its excerpt; a regression hides the whole session from `/resume`.
		expect(sessions.malformed).toMatchObject({ lastPrompt: "kept" });
	});

	it("names a session by the text of a malformed first prompt past the prefix window", async () => {
		// A memory recall ahead of the prompt fills the 4 KiB prefix window: the line scan past it reads the prompt.
		const recall = { type: "custom", customType: "memory-recall", data: { text: "m".repeat(6_000) } };
		// Malformed content that still holds text: a null block ahead of the text block.
		const prompt = { role: "user", content: [null, { type: "text", text: "kept" }] };
		const sessions = await scan([
			"late",
			[header("late"), JSON.stringify(recall), JSON.stringify({ type: "message", message: prompt })],
		]);
		// Malformed content yields the text it holds; a regression hides the whole session from `/resume`.
		expect(sessions.late).toMatchObject({ firstMessage: "kept" });
	});

	it("leaves the model unknown when the newest assistant reply has no identity", async () => {
		const sessions = await scan([
			"anonymous",
			[header("anonymous"), assistant("anthropic", "claude-sonnet-4-5"), anonymousAssistant()],
		]);
		// A regression shows the older reply's model for a session whose newest
		// reply came from a source that recorded no provider/model.
		expect(sessions.anonymous).toMatchObject({ status: "complete" });
		expect(sessions.anonymous).not.toHaveProperty("model");
	});

	it("strips control characters, C1 included, from the model before it reaches the picker", async () => {
		const sessions = await scan(
			// C0 escapes (ESC CSI, BEL) and a tab: the sequences go whole, the
			// tab becomes spaces — no "[31m" fragments survive.
			["crafted", [header("crafted"), assistant("acme", "model\u001b[31mred\u001b[0m\tevil\u0007")]],
			// C1 controls alone (CSI U+009B, OSC U+009D) never reach the row.
			["crafted1", [header("crafted1"), assistant("acme", "m\u009b31m\u009d")]],
		);
		// A regression lets a session file recolour the terminal row, set the
		// window title, or leave escape fragments like "[31m" on the row.
		expect(sessions.crafted).toMatchObject({ model: "acme/modelred   evil" });
		expect(sessions.crafted1).toMatchObject({ model: "acme/m31m" });
	});
});
