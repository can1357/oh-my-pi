import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error/classes";
import type { AcpTransportOptions, AgyConnection, AgyTransport } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { selectVibeModel, vibeToolName, VibeHost } from "@oh-my-pi/pi-ai/providers/vibe-acp/host";
import { VibeMcpServer } from "@oh-my-pi/pi-ai/providers/vibe-acp/mcp-server";
import type { Context, Message, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { type ContentBlock, RequestError, type SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { testModel } from "./helpers/uai2";

const PERMISSION_OPTIONS = [
	{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
	{ optionId: "allow_always", name: "Allow always", kind: "allow_always" as const },
	{ optionId: "reject_once", name: "Reject", kind: "reject_once" as const },
];

const READ_TOOL = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as unknown as NonNullable<Context["tools"]>[number];

interface FakeTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
	cancel(): void;
}

function modelOptions(values: string[], current: string, thinking = "medium"): SessionConfigOption[] {
	return [
		{
			id: "model",
			name: "Model",
			type: "select",
			currentValue: current,
			options: values.map(value => ({ value, name: value })),
		},
		{
			id: "thinking",
			name: "Thinking",
			type: "select",
			currentValue: thinking,
			options: ["off", "low", "medium", "high"].map(value => ({ value, name: value })),
		},
	] as SessionConfigOption[];
}

type PromptScript = (ctx: {
	options: AcpTransportOptions;
	sessionId: string;
	prompt: ContentBlock[];
	cancelled: Promise<void>;
}) => Promise<{ stopReason: string; usage?: Record<string, number> }>;

class Harness {
	readonly model: Model = testModel("mistral-vibe-acp" as never, "mistral-vibe", "deepseek-v4-1-flash") as Model;
	readonly timers: FakeTimer[] = [];
	readonly prompts: ContentBlock[][] = [];
	readonly sets: Array<{ configId: string; value: string }> = [];
	readonly permissions: string[] = [];
	cancels = 0;
	newSessionParams: unknown[] = [];
	initial = modelOptions(["mistral-medium-3-5", "deepseek-v4-1-flash-1017"], "mistral-medium-3-5");
	/** Options sent as a config_option_update right after session/new. */
	late: SessionConfigOption[] | undefined;
	scripts: PromptScript[] = [];
	#cancelled = Promise.withResolvers<void>();

	schedule = (delayMs: number, callback: () => void): FakeTimer => {
		const timer: FakeTimer = { delayMs, callback, cancelled: false, cancel: () => (timer.cancelled = true) };
		this.timers.push(timer);
		return timer;
	};

	host(): VibeHost {
		return new VibeHost({ schedule: this.schedule, startTransport: this.startTransport });
	}

	startTransport = (options: AcpTransportOptions): Promise<AgyTransport> => {
		let current = this.initial;
		const connection = {
			signal: new AbortController().signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async (params: unknown) => {
				this.newSessionParams.push(params);
				const sessionId = crypto.randomUUID();
				const late = this.late;
				if (late)
					// Arrives after the response, like Vibe's background catalog load.
					queueMicrotask(() => {
						current = late;
						options.onUpdate({
							sessionId,
							update: { sessionUpdate: "config_option_update", configOptions: late },
						});
					});
				return { sessionId, configOptions: this.initial };
			},
			loadSession: async () => ({ configOptions: current }),
			closeSession: async () => ({}),
			setSessionConfigOption: async (params: { configId: string; value: string }) => {
				this.sets.push({ configId: params.configId, value: params.value });
				current = current.map(option =>
					option.id === params.configId
						? ({ ...option, currentValue: params.value } as SessionConfigOption)
						: option,
				);
				return { configOptions: current };
			},
			prompt: async (params: { sessionId: string; prompt: ContentBlock[] }) => {
				this.prompts.push(params.prompt);
				this.#cancelled = Promise.withResolvers<void>();
				const script = this.scripts.shift();
				if (!script) throw new Error("unexpected prompt");
				return script({
					options,
					sessionId: params.sessionId,
					prompt: params.prompt,
					cancelled: this.#cancelled.promise,
				});
			},
			cancel: async () => {
				this.cancels++;
				this.#cancelled.resolve();
			},
		} as unknown as AgyConnection;
		return Promise.resolve({ connection, exited: new Promise<number>(() => undefined), close: () => undefined });
	};

	async step(messages: readonly Message[], host: VibeHost, extra: Partial<Context> = {}): Promise<StepWriter> {
		const writer = new StepWriter(this.model, new AssistantMessageEventStream());
		await host.step(this.model, { messages, ...extra } as Context, {}, writer);
		return writer;
	}
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function text(options: AcpTransportOptions, sessionId: string, chunk: string): void {
	options.onUpdate({
		sessionId,
		update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
	});
}

/** Vibe announces an MCP tool, asks permission, then calls it. */
async function callTool(
	harness: Harness,
	options: AcpTransportOptions,
	sessionId: string,
	toolName: string,
	args: unknown,
) {
	options.onUpdate({
		sessionId,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call-1",
			title: "tool",
			kind: "other",
			status: "pending",
			_meta: { tool_name: toolName, effect_kind: "tool" },
		},
	});
	const answer = options.onPermission({ sessionId, toolCall: { toolCallId: "call-1" }, options: PERMISSION_OPTIONS });
	const chosen = answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled";
	harness.permissions.push(chosen);
	if (chosen !== "allow_once") return undefined;
	return options.onCall(toolName.replace(/^mcp_omp\./, "").replace(/^omp_/, ""), args, undefined);
}

function textOf(blocks: ContentBlock[]): string {
	return blocks.map(block => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
}

describe("VibeHost", () => {
	it("waits for a late model catalog, selects the dated alias and inlines the system prompt once", async () => {
		const harness = new Harness();
		harness.initial = modelOptions(["mistral-medium-3-5"], "mistral-medium-3-5");
		harness.late = modelOptions(["mistral-medium-3-5", "deepseek-v4-1-flash-1017"], "mistral-medium-3-5");
		harness.scripts.push(async ({ options, sessionId }) => {
			text(options, sessionId, "hello");
			return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
		});
		harness.scripts.push(async ({ options, sessionId }) => {
			text(options, sessionId, "again");
			return { stopReason: "end_turn" };
		});
		const host = harness.host();
		const first = await harness.step([user("hi")], host, { systemPrompt: ["be terse", "use tools"] });

		expect(first.output.stopReason).toBe("stop");
		expect(first.output.content).toEqual([{ type: "text", text: "hello" }]);
		expect(first.output.usage.input).toBe(10);
		expect(first.output.providerPayload).toMatchObject({ type: "vibeAcp", conversationId: host.conversationId });
		expect(harness.sets).toEqual([{ configId: "model", value: "deepseek-v4-1-flash-1017" }]);
		expect(textOf(harness.prompts[0]!)).toContain("<system>\nbe terse\n\nuse tools\n</system>");
		expect(textOf(harness.prompts[0]!)).toContain("Use only tools whose names start with omp_");
		expect(harness.newSessionParams[0]).not.toHaveProperty("_meta");

		await harness.step([user("hi"), first.output, user("more")], host, { systemPrompt: ["be terse", "use tools"] });
		// Resumed turn: only the new input, no system prompt, and no repeated model write.
		expect(textOf(harness.prompts[1]!)).toBe("more");
		expect(harness.sets).toHaveLength(1);
	});

	it("fails before prompting when the model never appears", async () => {
		const harness = new Harness();
		harness.initial = modelOptions(["mistral-medium-3-5"], "mistral-medium-3-5");
		const host = harness.host();
		const pending = harness.step([user("hi")], host);
		let readiness: FakeTimer | undefined;
		for (let turn = 0; turn < 100 && !readiness; turn++) {
			await Promise.resolve();
			readiness = harness.timers.find(timer => timer.delayMs === 10_000 && !timer.cancelled);
		}
		expect(readiness).toBeDefined();
		readiness!.callback();
		await expect(pending).rejects.toThrow(/deepseek-v4-1-flash is unavailable/);
		expect(harness.prompts).toHaveLength(0);
		expect(harness.sets).toHaveLength(0);
	});

	it("does not set an already active model and sends the thinking level only when it differs", async () => {
		const harness = new Harness();
		harness.initial = modelOptions(["deepseek-v4-1-flash-1017"], "deepseek-v4-1-flash-1017", "high");
		harness.scripts.push(async ({ options, sessionId }) => {
			text(options, sessionId, "ok");
			return { stopReason: "end_turn" };
		});
		const writer = new StepWriter(harness.model, new AssistantMessageEventStream());
		await harness.host().step(harness.model, { messages: [user("hi")] } as Context, { reasoning: "low" }, writer);
		expect(harness.sets).toEqual([{ configId: "thinking", value: "low" }]);
	});

	it("parks an approved omp MCP call between steps and resumes the same turn with its result", async () => {
		const harness = new Harness();
		let output: unknown;
		harness.scripts.push(async ({ options, sessionId }) => {
			text(options, sessionId, "reading");
			output = await callTool(harness, options, sessionId, "mcp_omp.read", { path: "a.txt" });
			text(options, sessionId, "done");
			return { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } };
		});
		const host = harness.host();
		const messages: Message[] = [user("read a.txt")];
		const first = await harness.step(messages, host, { tools: [READ_TOOL] });
		expect(first.output.stopReason).toBe("toolUse");
		expect(harness.permissions).toEqual(["allow_once"]);
		const call = first.output.content.find(block => block.type === "toolCall");
		expect(call).toMatchObject({ name: "read", arguments: { path: "a.txt" } });
		expect(host.hasPendingTurn).toBe(true);

		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call!.type === "toolCall" ? call!.id : "",
			toolName: "read",
			content: [
				{ type: "text", text: "file body" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 0,
		};
		const second = await harness.step([...messages, first.output, result], host, { tools: [READ_TOOL] });
		expect(second.output.stopReason).toBe("stop");
		expect(second.output.content).toEqual([{ type: "text", text: "done" }]);
		// Images travel inside the MCP result; no extra prompt is needed.
		expect(output).toEqual({
			content: [
				{ type: "text", text: "file body" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
			isError: false,
		});
		expect(harness.prompts).toHaveLength(1);
		expect(harness.cancels).toBe(0);
	});

	it("allows Vibe's read-only skill tool without registering a host tool", async () => {
		const harness = new Harness();
		harness.scripts.push(async ({ options, sessionId }) => {
			options.onUpdate({
				sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "skill-1",
					title: "Loading skill: tower",
					kind: "other",
					status: "pending",
					_meta: { tool_name: "skill", effect_kind: "tool" },
				},
			});
			const answer = options.onPermission({
				sessionId,
				toolCall: { toolCallId: "skill-1" },
				options: PERMISSION_OPTIONS,
			});
			harness.permissions.push(answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled");
			text(options, sessionId, "continued");
			return { stopReason: "end_turn" };
		});
		const writer = await harness.step([user("hi")], harness.host());
		expect(writer.output.content).toEqual([{ type: "text", text: "continued" }]);
		expect(harness.permissions).toEqual(["allow_once"]);
	});

	it("refuses Vibe's own execution tool and lets the turn retry through the host bridge", async () => {
		const harness = new Harness();
		harness.scripts.push(async ({ options, sessionId }) => {
			expect(await callTool(harness, options, sessionId, "bash", { command: "ls" })).toBeUndefined();
			text(options, sessionId, "use omp_bash instead");
			return { stopReason: "end_turn" };
		});
		const writer = await harness.step([user("list")], harness.host(), { tools: [READ_TOOL] });
		expect(writer.output.content).toEqual([{ type: "text", text: "use omp_bash instead" }]);
		expect(harness.permissions).toEqual(["reject_once"]);
	});

	it("cancels the parked turn and sends the result as a new prompt when the user steers", async () => {
		const harness = new Harness();
		harness.scripts.push(async ({ options, sessionId, cancelled }) => {
			void callTool(harness, options, sessionId, "omp_read", { path: "a.txt" });
			await cancelled;
			return { stopReason: "cancelled" };
		});
		harness.scripts.push(async ({ options, sessionId }) => {
			text(options, sessionId, "continued");
			return { stopReason: "end_turn" };
		});
		const host = harness.host();
		const messages: Message[] = [user("read a.txt")];
		const first = await harness.step(messages, host, { tools: [READ_TOOL] });
		const call = first.output.content.find(block => block.type === "toolCall");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call!.type === "toolCall" ? call!.id : "",
			toolName: "read",
			content: [{ type: "text", text: "file body" }],
			isError: false,
			timestamp: 0,
		};
		const second = await harness.step([...messages, first.output, result, user("then summarize")], host, {
			tools: [READ_TOOL],
		});
		expect(second.output.content).toEqual([{ type: "text", text: "continued" }]);
		expect(harness.cancels).toBe(1);
		const late = textOf(harness.prompts[1]!);
		expect(late).toContain("file body");
		expect(late).toContain("then summarize");
	});

	it("maps Vibe's usage limit to a retryable 429", async () => {
		const harness = new Harness();
		harness.scripts.push(async () => {
			throw new RequestError(-31001, "Usage limit reached", {
				reason: "usage_limit",
				resetAt: new Date(Date.now() + 60_000).toISOString(),
			});
		});
		const failure = await harness.step([user("hi")], harness.host()).catch(error => error);
		expect(failure).toBeInstanceOf(ProviderHttpError);
		expect(failure.status).toBe(429);
		expect(failure.code).toBe("usage_limit");
		expect(Number(failure.headers.get("retry-after"))).toBeGreaterThan(0);
	});

	it("keeps a leading slash from running as a Vibe command", async () => {
		const harness = new Harness();
		harness.scripts.push(async ({ options, sessionId }) => {
			text(options, sessionId, "ok");
			return { stopReason: "end_turn" };
		});
		await harness.step([user("/compact the notes")], harness.host());
		expect(textOf(harness.prompts[0]!).startsWith("/")).toBe(false);
	});
});

describe("vibeToolName", () => {
	it("maps both installed and unqualified OMP bridge names, and leaves native tools unannounced", () => {
		const call = (name: string | undefined) => ({ _meta: name === undefined ? {} : { tool_name: name } }) as never;
		expect(vibeToolName(call("mcp_omp.read"))).toBe("read");
		expect(vibeToolName(call("omp_read"))).toBe("read");
		expect(vibeToolName(call("write_file"))).toBeUndefined();
		expect(vibeToolName(call(undefined))).toBeUndefined();
	});
});

describe("selectVibeModel", () => {
	const options = modelOptions(["deepseek-v4-1-flash-1017", "mistral-medium-3-5", "mistral-medium-3-5-0901"], "x");
	it("matches exact values, normalized names and unique dated prefixes", () => {
		expect(selectVibeModel(options, "DeepSeek V4.1 Flash")).toEqual({
			status: "set",
			value: "deepseek-v4-1-flash-1017",
		});
		expect(selectVibeModel(options, "mistral-medium-3-5")).toEqual({ status: "set", value: "mistral-medium-3-5" });
		expect(selectVibeModel(options, "mistral-medium").status).toBe("ambiguous");
		expect(selectVibeModel(options, "gpt").status).toBe("unavailable");
	});
});

describe("VibeMcpServer", () => {
	const tools = [{ name: "read", description: "Read", inputSchema: { type: "object" } }];

	/** One NDJSON client connection; resolves each reply by request id. */
	async function connect(port: number) {
		const replies = new Map<number, PromiseWithResolvers<Record<string, unknown>>>();
		let buffer = "";
		const socket = await Bun.connect({
			hostname: "127.0.0.1",
			port,
			socket: {
				data: (_socket, chunk) => {
					buffer += new TextDecoder().decode(chunk);
					for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
						const message = JSON.parse(buffer.slice(0, newline));
						buffer = buffer.slice(newline + 1);
						replies.get(message.id)?.resolve(message);
					}
				},
			},
		});
		return {
			request(id: number, method: string, params: unknown = {}) {
				const reply = Promise.withResolvers<Record<string, unknown>>();
				replies.set(id, reply);
				socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
				return reply.promise;
			},
			end: () => socket.end(),
		};
	}

	it("survives discovery disconnects, answers pooled calls and reports a call whose connection dropped", async () => {
		const calls: string[] = [];
		const parked = Promise.withResolvers<{ content: { type: "text"; text: string }[] }>();
		const lost = Promise.withResolvers<void>();
		const slowCalled = Promise.withResolvers<void>();
		let lostCount = 0;
		const server = new VibeMcpServer(
			tools,
			async name => {
				calls.push(name);
				if (name === "slow") slowCalled.resolve();
				return name === "read" ? { content: [{ type: "text", text: "body" }] } : parked.promise;
			},
			() => {
				lostCount++;
				lost.resolve();
			},
		);
		try {
			const discovery = await connect(server.port);
			expect(await discovery.request(1, "initialize", { protocolVersion: "2025-06-18" })).toMatchObject({
				result: { serverInfo: { name: "omp" } },
			});
			expect(await discovery.request(2, "tools/list")).toMatchObject({ result: { tools } });
			discovery.end();

			const pooled = await connect(server.port);
			expect(await pooled.request(1, "tools/call", { name: "read", arguments: {} })).toMatchObject({
				result: { content: [{ type: "text", text: "body" }] },
			});
			void pooled.request(2, "tools/call", { name: "slow", arguments: {} });
			await slowCalled.promise;
			pooled.end();
			await lost.promise;
			expect(calls).toEqual(["read", "slow"]);
			expect(lostCount).toBe(1);
		} finally {
			server.close();
		}
	});
});
