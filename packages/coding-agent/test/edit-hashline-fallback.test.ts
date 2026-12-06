import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, EarlierToolCall, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore, replaceEditSchema } from "@oh-my-pi/pi-coding-agent/edit";
import { HashlineFallback, isHashlineRejection } from "@oh-my-pi/pi-coding-agent/edit/hashline-fallback";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { getToolConversationState } from "@oh-my-pi/pi-coding-agent/tools/tool-state";
import { resolveFileDisplayMode } from "@oh-my-pi/pi-coding-agent/utils/file-display-mode";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { fileToolSession } from "./helpers/Ucodingagen24";

const ENV_KEYS = ["PI_EDIT_VARIANT", "PI_STRICT_EDIT_MODE"] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, Bun.env[key]]));

/** A hashline edit the engine refuses: `#0000` is a tag the session never issued. */
const rejected = (file: string) => ({ input: `[${file}#0000]\nPUT 1.=1:\n+A` });

let tempDir: string;

beforeEach(async () => {
	for (const key of ENV_KEYS) delete Bun.env[key];
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hashline-fallback-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) delete Bun.env[key];
		else Bun.env[key] = originalEnv[key];
	}
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

describe("HashlineFallback", () => {
	test("calls for the switch on the third rejection in a row, not the second", async () => {
		const fallback = new HashlineFallback();
		expect(fallback.record(true)).toBeUndefined();
		expect(fallback.record(true)).toBeUndefined();
		expect(fallback.record(true)).toEqual({ rejected: 3, calls: 3, consecutive: true });
		expect(fallback.engaged).toBe(false);
		expect(await fallback.engage()).toBe(true);
		expect(fallback.engaged).toBe(true);
	});

	test("a successful edit ends a run of rejections", () => {
		const fallback = new HashlineFallback();
		for (const rejected of [true, true, false, true, true]) expect(fallback.record(rejected)).toBeUndefined();
		expect(fallback.record(true)).toEqual({ rejected: 3, calls: 3, consecutive: true });
	});

	test("calls for the switch once more than a quarter of the last eight edits were rejected", () => {
		const fallback = new HashlineFallback();
		for (const rejected of [true, false, true, false, false, false, false]) {
			expect(fallback.record(rejected)).toBeUndefined();
		}
		expect(fallback.record(true)).toEqual({ rejected: 3, calls: 8, consecutive: false });

		const quarter = new HashlineFallback();
		for (const rejected of [true, false, false, false, false, false, false, true]) {
			expect(quarter.record(rejected)).toBeUndefined();
		}
	});

	test("switches when the prompt rebuild commits, rendering the rebuild with the switch", async () => {
		const fallback = new HashlineFallback();
		const rendered = Promise.withResolvers<void>();
		const publish = Promise.withResolvers<void>();
		// Read outside the rebuild while it renders, as a request sampling the live schema would.
		const outside = rendered.promise.then(() => fallback.engaged);
		const switching = fallback.engage(async commit => {
			expect(fallback.engaged).toBe(true);
			rendered.resolve();
			await publish.promise;
			commit();
		});
		expect(await outside).toBe(false);
		publish.resolve();
		expect(await switching).toBe(true);
		expect(fallback.engaged).toBe(true);

		const failing = new HashlineFallback();
		await expect(
			failing.engage(async () => {
				throw new Error("render failed");
			}),
		).rejects.toThrow("render failed");
		expect(failing.engaged).toBe(false);
	});

	test("counts the engine refusing the payload, not failures around it", () => {
		expect(
			["parse", "unknown_tag", "stale_tag", "out_of_range", "ambiguous_boundary"].every(isHashlineRejection),
		).toBe(true);
		expect(
			["io", "write_failed", "plan_mode", "no_change", "file_not_found", undefined].some(isHashlineRejection),
		).toBe(false);
	});
});

describe("EditTool hashline fallback", () => {
	async function setup() {
		const session = fileToolSession(tempDir, Settings.isolated());
		const file = path.join(tempDir, "a.ts");
		await Bun.write(file, "a\n");
		const tool = new EditTool(session);
		const reject = (id: string) => tool.execute(id, rejected("a.ts"));
		return { session, file, tool, reject };
	}

	test("the third rejected hashline edit switches the session to replace and says so", async () => {
		const { session, file, tool, reject } = await setup();
		for (const id of ["first", "second"]) {
			const result = await reject(id);
			expect(result.isError).toBe(true);
			expect(result.content).toHaveLength(1);
		}
		expect(tool.mode).toBe("hashline");

		const third = await reject("third");
		expect(third.isError).toBe(true);
		expect(third.content[1]).toMatchObject({
			type: "text",
			text: expect.stringContaining("switches from hashline to the replace format"),
		});
		expect(tool.mode).toBe("replace");
		expect(tool.parameters).toBe(replaceEditSchema);
		expect(resolveFileDisplayMode(session).hashLines).toBe(false);

		// A hashline call the model wrote in the same response still applies as hashline.
		const tag = getEditStore(session).recordSnapshot(file, "a\n");
		const late = await tool.execute("late", { input: `[a.ts#${tag}]\nPUT 1.=1:\n+A` });
		expect(late.isError).not.toBe(true);
		expect(await Bun.file(file).text()).toBe("A\n");
	});

	test("counts a batch's outcomes in the order the model made the calls, not the order they finish", async () => {
		const { session, tool } = await setup();
		// One response edits five files: rejected, accepted, rejected, rejected, accepted. The first
		// accepted edit finishes after the two rejections behind it; counted as they finish, the three
		// rejections would run together and switch the session.
		const names = ["r1.ts", "s2.ts", "r3.ts", "r4.ts", "s5.ts"];
		const params: Array<{ input: string }> = [];
		for (const name of names) {
			const file = path.join(tempDir, name);
			await Bun.write(file, "a\n");
			const tag = name.startsWith("s") ? getEditStore(session).recordSnapshot(file, "a\n") : "0000";
			params.push({ input: `[${name}#${tag}]\nPUT 1.=1:\n+A` });
		}
		const agentTool: Tool = tool;
		const calls = params.map((args, index): EarlierToolCall => ({
			id: `call-${index}`,
			name: "edit",
			tool: agentTool,
			args,
			effect: "write",
		}));
		const settled = calls.map(() => Promise.withResolvers<void>());
		const finished = new Set<number>();
		const waitingOnSlow = new Set<number>();
		const slowStart = Promise.withResolvers<void>();
		// The edit of s2.ts starts once the edits of r3.ts and r4.ts have each finished or wait for it.
		const releaseSlow = () => {
			if ([2, 3].every(index => finished.has(index) || waitingOnSlow.has(index))) slowStart.resolve();
		};
		const results = calls.map((call, index) => {
			const toolCall: ToolCallContext = {
				batchId: "batch",
				index,
				total: calls.length,
				toolCalls: calls.map(({ id, name }) => ({ id, name })),
				earlierSettled: matches => {
					const waits = calls
						.slice(0, index)
						.flatMap((earlier, at) => (matches(earlier) ? [settled[at].promise] : []));
					if (index > 1 && matches(calls[1])) {
						waitingOnSlow.add(index);
						releaseSlow();
					}
					if (index === 1) waits.push(slowStart.promise);
					return waits.length === 0 ? undefined : Promise.all(waits).then(() => undefined);
				},
			};
			return tool
				.execute(call.id, params[index], undefined, undefined, { toolCall } as AgentToolContext)
				.finally(() => {
					finished.add(index);
					releaseSlow();
					settled[index].resolve();
				});
		});
		const outcomes = await Promise.all(results);
		expect(outcomes.map(result => result.isError === true)).toEqual([true, false, true, true, false]);
		expect(outcomes.map(result => result.content.length)).toEqual([1, 1, 1, 1, 1]);
		expect(tool.mode).toBe("hashline");
	});

	test("a conversation a session switch is replacing no longer switches the tool", async () => {
		const { session, tool, reject } = await setup();
		for (const id of ["first", "second", "third"]) await reject(id);
		expect(tool.mode).toBe("replace");

		// A session switch renders the resumed session's prompt while the departing conversation's
		// tool state is still in place.
		const state = getToolConversationState(session);
		state.superseded = true;
		expect(tool.mode).toBe("hashline");
		expect(resolveFileDisplayMode(session).hashLines).toBe(true);

		// A switch that rolls back leaves the conversation as it was.
		state.superseded = false;
		expect(tool.mode).toBe("replace");
	});

	test("edit calls the loop rejects for their arguments count, and the next call validates as replace", async () => {
		const { tool, file } = await setup();
		// pi-style arguments miss the hashline schema's `input`, so the loop answers them without running the tool.
		const piStyle = { path: "a.ts", edits: JSON.stringify([{ oldText: "a", newText: "b" }]) };
		const call = (id: string, args: Record<string, unknown>) => ({
			content: [{ type: "toolCall" as const, id, name: "edit", arguments: args }],
		});
		const mock = createMockModel({
			responses: [
				call("first", piStyle),
				call("second", piStyle),
				call("third", piStyle),
				call("fourth", { path: "a.ts", old_string: "a", new_string: "b" }),
				{ content: ["done"] },
			],
		});
		const agentTool: Tool = tool;
		const loop = agentLoop(
			[{ role: "user", content: "edit a.ts", timestamp: Date.now() }],
			{ systemPrompt: [""], messages: [], tools: [agentTool] },
			{
				model: mock.model,
				convertToLlm: messages => messages.filter(message => message.role !== "custom") as Message[],
				getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
			},
			undefined,
			mock.stream,
		);
		const results = (await loop.result()).filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);

		expect(results.map(result => result.isError)).toEqual([true, true, true, false]);
		expect(results.map(result => result.content.length)).toEqual([1, 1, 2, 1]);
		expect(results[2].content[1]).toMatchObject({
			text: expect.stringContaining("switches from hashline to the replace format"),
		});
		// The request after the switch describes `edit` in the replace format, and its call applies as one.
		const advertised = mock.calls[3].context.tools?.find(entry => entry.name === "edit");
		expect(JSON.stringify(advertised?.parameters)).toContain("old_string");
		expect(await Bun.file(file).text()).toBe("b\n");
	});

	test("PI_EDIT_VARIANT keeps hashline however many edits are rejected", async () => {
		Bun.env.PI_EDIT_VARIANT = "hashline";
		const { tool, reject } = await setup();
		for (const id of ["first", "second", "third", "fourth"]) {
			const result = await reject(id);
			expect(result.isError).toBe(true);
			expect(result.content).toHaveLength(1);
		}
		expect(tool.mode).toBe("hashline");
	});
});

describe("hashline fallback in an agent session", () => {
	/** The edit grammar the next request takes: in its `edit` schema, and in its system prompt's tool descriptors. */
	async function requestGrammar(session: AgentSession) {
		const context = await session.agent.buildSideRequestContext([]);
		const edit = context.tools?.find(tool => tool.name === "edit");
		if (!edit) throw new Error("Missing provider edit tool");
		const grammar = (text: string) => (text.includes("old_string") ? "replace" : "hashline");
		return {
			schema: grammar(JSON.stringify(edit.parameters)),
			prompt: grammar((context.systemPrompt ?? []).join("\n")),
		};
	}

	test("switches the edit schema and the system prompt together, and a resumed conversation starts on hashline", async () => {
		await using kit = new LeanSessionKit("@pi-hashline-fallback-", { keys: ["openai"] });
		const dir = kit.dir.path();
		await Bun.write(kit.dir.join("a.ts"), "a\n");
		const session = await kit.start({
			sessionManager: SessionManager.create(dir, kit.dir.join("sessions")),
			settings: Settings.isolated({ inlineToolDescriptors: "on" }),
			toolNames: ["read", "edit"],
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		const edit = session.getToolByName("edit");
		if (!edit) throw new Error("Missing edit tool");
		const hashline = { schema: "hashline", prompt: "hashline" };
		expect(await requestGrammar(session)).toEqual(hashline);

		// A prompt rebuild that fails leaves both on hashline; the next rejection switches them.
		const rebuild = vi.spyOn(session, "refreshBaseSystemPrompt").mockRejectedValueOnce(new Error("render failed"));
		for (const id of ["first", "second", "third"]) {
			expect((await edit.execute(id, rejected("a.ts"))).content).toHaveLength(1);
		}
		expect(rebuild).toHaveBeenCalledTimes(1);
		expect(await requestGrammar(session)).toEqual(hashline);
		expect((await edit.execute("fourth", rejected("a.ts"))).content).toHaveLength(2);
		const replace = { schema: "replace", prompt: "replace" };
		expect(await requestGrammar(session)).toEqual(replace);

		const earlier = SessionManager.create(dir, kit.dir.join("sessions"));
		earlier.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		await earlier.ensureOnDisk();
		await earlier.flush();
		const earlierFile = earlier.getSessionFile();
		await earlier.close();
		if (!earlierFile) throw new Error("Missing earlier session file");
		// A switch that rolls back leaves the conversation on replace.
		vi.spyOn(session.agent, "subscribe").mockImplementationOnce(() => {
			throw new Error("late switch failure");
		});
		await expect(session.switchSession(earlierFile)).rejects.toThrow("late switch failure");
		expect(await requestGrammar(session)).toEqual(replace);
		expect(await session.switchSession(earlierFile)).toBe(true);
		expect(await requestGrammar(session)).toEqual(hashline);
	}, 30_000);
});
