/**
 * A tool, a model request and the end of a run each wait until the transcript they rest on is saved.
 * Exercised with a real session file, and with a store whose writes the test holds back.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ShellArgsSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sonnet, stubTool } from "./helpers/agent-session-setup";
import {
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const MARKER = "tool_execution_start";
const unused = async (): Promise<never> => {
	throw new Error("not exercised by these tests");
};

/** Holds the first write whose text contains `needle` until `release()`. */
class HeldBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly held = Promise.withResolvers<void>();
	readonly #gate = Promise.withResolvers<void>();
	needle: string | undefined;

	release(): void {
		this.#gate.resolve();
	}
	async #hold(text: string): Promise<void> {
		if (this.needle === undefined || !text.includes(this.needle)) return;
		this.needle = undefined;
		this.held.resolve();
		await this.#gate.promise;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const content = Buffer.from(this.files.get(path) ?? "");
		return [
			content.subarray(0, prefixBytes).toString(),
			suffixBytes > 0 ? content.subarray(-suffixBytes).toString() : "",
		];
	}
	async append(path: string, line: string): Promise<void> {
		await this.#hold(line);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string): Promise<void> {
		await this.#hold(content);
		this.files.set(path, content);
	}
	updateSessionTitle = unused;
	truncate = unused;
	remove = unused;
	move = unused;

	get text(): string {
		return [...this.files.values()].join("");
	}
}

async function heldSession(needle: string | undefined, options: TestSessionOptions) {
	const backend = new HeldBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const sessionManager = SessionManager.create("/cwd", "/sessions/proj", storage);
	await sessionManager.ensureOnDisk();
	await storage.drain();
	const test = createTestSession({ ...options, sessionManager });
	// Runs before the session's own dispose, which waits for the store.
	onDispose(() => backend.release());
	backend.needle = needle;
	return { ...test, storage, backend };
}

/** Let everything that is not waiting for the held write run. */
const settle = () => Bun.sleep(30);

const toolCall = { type: "toolCall" as const, id: "call-1", name: "probe", arguments: {} };

afterEach(disposeTestSessions);

describe("saving before going on", () => {
	it("has a tool's start marker in the session file when the tool starts", async () => {
		let atStart: string | undefined;
		const tool = stubTool("probe", async () => {
			atStart = fs.readFileSync(sessionManager.getSessionFile()!, "utf8");
			return { content: [{ type: "text", text: "done" }] };
		});
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			tools: [tool],
			responses: [{ content: [toolCall] }, { content: ["ok"] }],
		});
		await session.prompt("go");
		expect(atStart).toContain(MARKER);
	});

	it("starts a tool only after a slow write of its marker", async () => {
		let started = false;
		const tool = stubTool("probe", async () => {
			started = true;
			return { content: [{ type: "text", text: "done" }] };
		});
		const { session, backend } = await heldSession(MARKER, {
			tools: [tool],
			responses: [{ content: [toolCall] }, { content: ["ok"] }],
		});
		const run = session.prompt("go");
		await backend.held.promise;
		await settle();
		expect(started).toBe(false);
		backend.release();
		await run;
		expect(started).toBe(true);
	});

	it("holds a tool that drains interrupts until its marker is saved, whatever message arrives", async () => {
		let started = false;
		const tool: AgentTool = {
			...stubTool("probe", async () => {
				started = true;
				return { content: [{ type: "text", text: "done" }] };
			}),
			interruptible: true,
			handlesToolInterrupt: true,
		};
		const { session, backend } = await heldSession(MARKER, {
			tools: [tool],
			responses: [{ content: [toolCall] }, { content: ["ok"] }],
		});
		const run = session.prompt("go");
		await backend.held.promise;
		session.agent.steer({ role: "user", content: "change of plan", timestamp: Date.now() });
		await settle();
		expect(started).toBe(false);
		backend.release();
		await run;
		expect(started).toBe(true);
	});

	it("does not run a tool whose wait was stopped", async () => {
		let started = false;
		const tool = stubTool("probe", async () => {
			started = true;
			return { content: [{ type: "text", text: "done" }] };
		});
		const { session, backend } = await heldSession(MARKER, {
			tools: [tool],
			responses: [{ content: [toolCall] }, { content: ["ok"] }],
		});
		const run = session.prompt("go");
		await backend.held.promise;
		await settle();
		await session.abort();
		await run;
		backend.release();
		await settle();
		expect(started).toBe(false);
	});

	it("sends a request only after the message is saved", async () => {
		const { session, backend, mock } = await heldSession("first message", { responses: [{ content: ["ok"] }] });
		const run = session.prompt("first message");
		await backend.held.promise;
		await settle();
		expect(mock.calls).toHaveLength(0);
		backend.release();
		await run;
		expect(mock.calls).toHaveLength(1);
	});

	it("has the first message in a fresh session's file when the first request is sent", async () => {
		const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().join("sessions"));
		const file = sessionManager.getSessionFile()!;
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		let atRequest: string | undefined;
		const { session } = createTestSession({
			sessionManager,
			agent: {
				streamFn: (model, context, options) => {
					atRequest = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
					return mock.stream(model, context, options);
				},
			},
		});
		expect(fs.existsSync(file)).toBe(false);
		await session.prompt("first message");
		expect(atRequest).toContain("first message");
	});

	it("sends a request only after the head it sends is saved", async () => {
		const { session, backend, mock } = await heldSession(COMMITTED_HEAD_CUSTOM_TYPE, {
			responses: [{ content: ["ok"] }],
		});
		const run = session.prompt("go");
		await backend.held.promise;
		await settle();
		expect(mock.calls).toHaveLength(0);
		backend.release();
		await run;
		expect(mock.calls).toHaveLength(1);
	});

	/** A session whose system prompt names its tools, so another tool set makes a new head. */
	function sessionWithHeads(usage?: Partial<Usage>) {
		const tools = ["read", "bash"].map(name => stubTool(name, async () => ({ content: [] })));
		return heldSession(undefined, {
			tools: [tools[0]!],
			responses: ["one", "two", "three"].map(text => ({ content: [text], usage })),
			// The replies name the session's model, whose cache they keep warm.
			mock: { provider: "anthropic", id: "claude-sonnet-4-5" },
			config: {
				toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
				builtInToolNames: ["read", "bash"],
				rebuildSystemPrompt: async names => ({ systemPrompt: [`tools:${names.join(",")}`] }),
			},
		});
	}

	/** The data of the branch's newest `committed-head` entry, which a resume adopts. */
	function newestHeadOf(sessionManager: SessionManager): unknown {
		const entry = sessionManager
			.getBranch()
			.findLast(candidate => candidate.type === "custom" && candidate.customType === COMMITTED_HEAD_CUSTOM_TYPE);
		return entry?.type === "custom" ? entry.data : undefined;
	}

	it("keeps the last sent head as the branch's newest when stopped while a new one is saved", async () => {
		const { session, sessionManager, backend, mock } = await sessionWithHeads();
		const newestHead = () => newestHeadOf(sessionManager);
		await session.setActiveToolPresentation(["read"], []);
		await session.prompt("first");
		expect(newestHead()).toMatchObject({ systemPrompt: ["tools:read"] });

		await session.setActiveToolPresentation(["read", "bash"], []);
		backend.needle = COMMITTED_HEAD_CUSTOM_TYPE;
		const stopped = session.prompt("second");
		await backend.held.promise;
		await settle();
		await session.abort();
		await stopped;
		backend.release();
		expect(mock.calls).toHaveLength(1);
		expect(newestHead()).toMatchObject({ systemPrompt: ["tools:read"] });

		await session.prompt("third");
		expect(mock.calls[1]!.context.systemPrompt).toEqual(["tools:read,bash"]);
		expect(newestHead()).toMatchObject({ systemPrompt: ["tools:read,bash"] });
	});

	it.each(["a fresh session", "a session switched to another model", "a session without recorded heads"])(
		"does not adopt the head of a stopped first request when reopening %s",
		async kind => {
			const backend = new HeldBackend();
			const held = new IndexedSessionStorage(backend);
			await held.initialize();
			const sessionManager = SessionManager.create("/cwd", "/sessions/proj", held);
			await sessionManager.ensureOnDisk();
			await held.drain();
			const opus = buildModel({ ...sonnet(), id: "claude-opus-4-5", name: "Opus" });
			const model = kind === "a session switched to another model" ? opus : sonnet();
			const open = (manager: SessionManager, names: string[], startModel = model) => {
				const tools = ["read", "bash"].map(name => stubTool(name, async () => ({ content: [] })));
				const rebuildSystemPrompt = async (active: string[]) => ({ systemPrompt: [`tools:${active.join(",")}`] });
				return createTestSession({
					sessionManager: manager,
					model: startModel,
					tools: tools.filter(tool => names.includes(tool.name)),
					responses: ["one", "two"].map(text => ({ content: [text], usage: { cacheWrite: 5_000 } })),
					mock: { provider: "anthropic", id: startModel.id },
					config: {
						toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
						builtInToolNames: ["read", "bash"],
						rebuildSystemPrompt,
					},
				});
			};
			if (kind === "a session without recorded heads") {
				// Its last reply keeps the model's cache warm, so an adopted head would be sent as it is.
				sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
				const { usage } = await createMockModel({ responses: [{ content: ["x"], usage: { cacheWrite: 5_000 } }] })
					.stream(model, { messages: [] })
					.result();
				sessionManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "earlier reply" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage,
					stopReason: "stop",
					timestamp: Date.now(),
				});
			}
			const first = open(
				sessionManager,
				["read"],
				kind === "a session switched to another model" ? sonnet() : model,
			);
			onDispose(() => backend.release());
			await first.session.setActiveToolPresentation(["read"], []);
			if (kind === "a session switched to another model") {
				await first.session.prompt("on the first model");
				first.session.agent.setModel(opus);
			}
			const sent = first.mock.calls.length;
			backend.needle = COMMITTED_HEAD_CUSTOM_TYPE;
			const stopped = first.session.prompt("stopped");
			await backend.held.promise;
			await settle();
			await first.session.abort();
			await stopped;
			backend.release();
			await held.drain();
			expect(first.mock.calls).toHaveLength(sent);
			await first.session.dispose();

			const file = sessionManager.getSessionFile()!;
			const reopenedManager = await SessionManager.open(file, "/sessions/proj", held);
			const reopened = open(reopenedManager, ["read", "bash"]);
			expect(reopened.session.agent.state.systemPrompt).toEqual(["Test"]);
			await reopened.session.setActiveToolPresentation(["read", "bash"], []);
			await reopened.session.prompt("again");
			expect(reopened.mock.calls.map(call => call.context.systemPrompt)).toEqual([["tools:read,bash"]]);

			// A new session file that ends at the unsent head leaves the entry withdrawing it behind.
			const unsent = reopenedManager.getEntries().find(entry => reopenedManager.isWithdrawnHead(entry.id))!;
			reopenedManager.createBranchedSession(unsent.id);
			expect(newestHeadOf(reopenedManager)).toBeUndefined();
		},
	);

	it.each(["/new", "a session switch"])(
		"keeps the last sent head as the newest of the session %s leaves while a new one is saved",
		async transition => {
			const { session, sessionManager, storage, backend, mock } = await sessionWithHeads();
			const left = sessionManager.getSessionFile()!;
			const other = SessionManager.create("/cwd", "/sessions/proj", storage);
			await other.ensureOnDisk();
			await session.setActiveToolPresentation(["read"], []);
			await session.prompt("first");
			await session.setActiveToolPresentation(["read", "bash"], []);
			backend.needle = COMMITTED_HEAD_CUSTOM_TYPE;
			const stopped = session.prompt("second");
			await backend.held.promise;
			await settle();

			const moved = transition === "/new" ? session.newSession() : session.switchSession(other.getSessionFile()!);
			await settle();
			backend.release();
			expect(await moved).toBe(true);
			await stopped;
			await storage.drain();
			expect(mock.calls).toHaveLength(1);
			const heads = backend.files
				.get(left)!
				.split("\n")
				.filter(line => line.includes(COMMITTED_HEAD_CUSTOM_TYPE))
				.map(line => JSON.parse(line).data.systemPrompt);
			expect(heads).toEqual([["tools:read"], ["tools:read,bash"], ["tools:read"]]);
		},
	);

	it.each([
		{ change: "only while exploring", withRewind: [] },
		{ change: "again in the turn that rewinds", withRewind: ["write"] },
	])(
		"keeps the last sent head as the newest when stopped after a rewind and the head changed $change",
		async ({ withRewind }) => {
			const call = (name: string) => ({ type: "toolCall" as const, id: `call-${name}`, name, arguments: {} });
			const base = ["checkpoint", "rewind", "bash", "write"];
			const extra = ["read", "grep"].map(name => stubTool(name));
			const text = [{ type: "text" as const, text: "done" }];
			const tools = [
				stubTool("checkpoint", async () => ({
					content: text,
					details: { goal: "look", startedAt: "2026-01-01T00:00:00.000Z" },
				})),
				stubTool("rewind", async () => {
					// The next head entry is written on the rewind branch.
					backend.needle = COMMITTED_HEAD_CUSTOM_TYPE;
					return { content: text, details: { report: "findings", rewound: true } };
				}),
				stubTool("bash", async () => {
					await session.setActiveToolPresentation([...base, "read"], []);
					return { content: text };
				}),
				stubTool("write", async () => {
					await session.setActiveToolPresentation([...base, "read", "grep"], []);
					return { content: text };
				}),
			];
			const { session, sessionManager, backend, mock } = await heldSession(undefined, {
				tools,
				responses: [
					{ content: [call("checkpoint")] },
					{ content: [call("bash")] },
					{ content: [...withRewind.map(call), call("rewind")] },
					{ content: ["not sent"] },
				],
				config: {
					toolRegistry: new Map([...tools, ...extra].map(tool => [tool.name, tool])),
					builtInToolNames: [...base, "read", "grep"],
					rebuildSystemPrompt: async names => ({ systemPrompt: [`tools:${names.join(",")}`] }),
				},
			});
			await session.setActiveToolPresentation(base, []);
			const run = session.prompt("go");
			await backend.held.promise;
			await settle();
			await session.abort();
			await run;
			backend.release();

			const sent = mock.calls.map(request => request.context.systemPrompt);
			expect(sent).toHaveLength(3);
			expect(sent[2]).not.toEqual(sent[0]);
			expect(newestHeadOf(sessionManager)).toMatchObject({ systemPrompt: sent[2] });
		},
	);

	/** A reply that leaves the prompt cache warm: a head then stays in use until a forced change. */
	const CACHED = { cacheWrite: 5_000 };

	const userEntry = (sessionManager: SessionManager, text: string) =>
		sessionManager
			.getEntries()
			.find(
				entry => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry).includes(text),
			)!.id;

	it.each(["navigateTree", "branch"] as const)(
		"sends an edited prompt with the head its first version was sent with after %s",
		async move => {
			const { session, sessionManager, mock } = await sessionWithHeads(CACHED);
			await session.setActiveToolPresentation(["read"], []);
			await session.prompt("first");
			await session.setActiveToolPresentation(["read", "bash"], []);
			await session.forceHeadFold();
			await session.prompt("second");
			await session[move](userEntry(sessionManager, "second"));
			await session.prompt("edited");
			const sent = mock.calls.map(call => call.context.systemPrompt);
			expect(sent).toEqual([["tools:read"], ["tools:read,bash"], ["tools:read,bash"]]);
		},
	);

	it.each([
		{ move: "navigateTree", goal: false },
		{ move: "branch", goal: false },
		// The goal's context message stays on the branch, between the unsent head and the cut.
		{ move: "navigateTree", goal: true },
		{ move: "branch", goal: true },
	] as const)(
		"does not take the head of a stopped request as sent when its prompt is edited after $move (goal: $goal)",
		async ({ move, goal }) => {
			const { session, sessionManager, backend, mock } = await sessionWithHeads(CACHED);
			if (goal) await session.goalRuntime.createGoal({ objective: "ship it" });
			await session.setActiveToolPresentation(["read"], []);
			await session.prompt("first");
			await session.setActiveToolPresentation(["read", "bash"], []);
			await session.forceHeadFold();
			backend.needle = COMMITTED_HEAD_CUSTOM_TYPE;
			const stopped = session.prompt("second");
			await backend.held.promise;
			await settle();
			await session.abort();
			await stopped;
			backend.release();
			await session[move](userEntry(sessionManager, "second"));
			await session.prompt("edited");
			expect(mock.calls.map(call => call.context.systemPrompt)).toEqual([["tools:read"], ["tools:read"]]);
		},
	);

	it("removes the prompt of an accepted empty stop although its request carried a new head", async () => {
		const { session, sessionManager } = createTestSession({ responses: [{ content: [] }] });
		await session.sendCustomMessage(
			{ customType: "host-prompt", content: "Run an empty turn", display: false, attribution: "agent" },
			{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		await session.waitForIdle();
		expect(newestHeadOf(sessionManager)).toBeDefined();
		expect(sessionManager.getBranch().filter(entry => entry.type === "custom_message")).toEqual([]);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("sends nothing when stopped during the wait, and still saves the message", async () => {
		const { session, backend, mock } = await heldSession("first message", { responses: [{ content: ["ok"] }] });
		const run = session.prompt("first message");
		await backend.held.promise;
		await settle();
		await session.abort();
		await run;
		expect(mock.calls).toHaveLength(0);
		backend.release();
		await session.sessionManager.flush();
		expect(backend.text).toContain("first message");
		expect(mock.calls).toHaveLength(0);
	});

	it("reports the end of a run only after the reply is saved", async () => {
		const { session, backend } = await heldSession("the reply", { responses: [{ content: ["the reply"] }] });
		let ended = false;
		session.subscribe(event => {
			if (event.type === "agent_end") ended = true;
		});
		let returned = false;
		const run = session.prompt("go").then(() => {
			returned = true;
		});
		await backend.held.promise;
		await settle();
		expect({ ended, returned }).toEqual({ ended: false, returned: false });
		backend.release();
		await run;
		await session.waitForRunEnd();
		expect(ended).toBe(true);
		expect(backend.text).toContain("the reply");
	});

	it("has the marker of a tool Cursor runs mid-reply in a fresh session's file when the tool starts", async () => {
		const cwd = harnessDir().path();
		const sessionManager = SessionManager.create(cwd, harnessDir().join("sessions"));
		const model = buildModel({ ...sonnet(), api: "cursor-agent", provider: "cursor", compat: undefined });
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			...createTestRegistry("cursor"),
			sessionManager,
			model,
			settings: Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["bash"],
		});
		onDispose(() => session.dispose());
		const file = sessionManager.getSessionFile()!;
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const seen: string[] = [];
		session.agent.streamFn = async (requested, context, options?: SimpleStreamOptions) => {
			const handlers = options!.cursorExecHandlers!;
			const args = (toolCallId: string) => create(ShellArgsSchema, { command: `cat '${file}'`, toolCallId });
			const streamed = await handlers.shellStream!(args("cursor-1"), { onStdout: () => {}, onStderr: () => {} });
			const plain = await handlers.shell!(args("cursor-2"));
			seen.push(JSON.stringify(streamed), JSON.stringify(plain));
			return mock.stream(requested, context, options);
		};
		await session.prompt("go");
		expect(seen[0]).toMatch(/tool_execution_start.*cursor-1/);
		expect(seen[1]).toMatch(/tool_execution_start.*cursor-2/);
	});
});
