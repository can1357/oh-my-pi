import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { AssistantMessage, Context, Message, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type {
	McpServer,
	NewSessionRequest,
	PromptRequest,
	PromptResponse,
	SessionConfigOption,
	SessionModeState,
	SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import {
	VibeHost,
	type VibeConnection,
	type VibeHostOptions,
	type VibeScheduler,
	type VibeTimer,
	type VibeTransport,
	type VibeTransportOptions,
} from "../src/providers/vibe-cli/host";
import type { McpToolOutput } from "../src/providers/vibe-cli/mcp-http";
import { StepWriter } from "../src/providers/vibe-cli/step-writer";
import { testModel, toolResultMessage } from "./helpers/uai2";

const model = testModel("vibe-acp", "vibe-cli", "mistral-5-0-flash", {
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: Effort.High },
});
const tools = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeVibe implements VibeTransport {
	readonly options: VibeTransportOptions;
	readonly mcpServer: McpServer = { type: "http", name: "omp", url: "http://127.0.0.1:1/mcp", headers: [] };
	readonly exits = Promise.withResolvers<number>();
	readonly exited = this.exits.promise;
	readonly connection: VibeConnection;
	readonly prompts: FakePrompt[] = [];
	readonly newSessionRequests: NewSessionRequest[] = [];
	readonly configCalls: { configId: string; value: string | boolean }[] = [];
	readonly sessions: string[] = [];
	readonly #pending = new Set<FakePrompt>();
	readonly #abort = new AbortController();
	readonly #promptWaiters: { count: number; resolve(): void }[] = [];
	#config = { model: "mistral-large-4-0", thinking: "high", mode: "accept-edits" };
	closed = false;
	currentId = "";

	constructor(options: VibeTransportOptions) {
		this.options = options;
		this.connection = {
			signal: this.#abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async request => {
				this.newSessionRequests.push(request);
				this.currentId = crypto.randomUUID();
				this.sessions.push(this.currentId);
				return {
					sessionId: this.currentId,
					configOptions: this.configOptions(),
					modes: this.modes(),
				};
			},
			loadSession: async request => {
				this.currentId = request.sessionId;
				return { configOptions: this.configOptions(), modes: this.modes() };
			},
			closeSession: async () => ({}),
			deleteSession: async () => {},
			setSessionConfigOption: async request => {
				this.configCalls.push({ configId: request.configId, value: request.value });
				if (request.configId === "model" && typeof request.value === "string") this.#config.model = request.value;
				if (request.configId === "thinking" && typeof request.value === "string")
					this.#config.thinking = request.value;
				if (request.configId === "mode" && typeof request.value === "string") this.#config.mode = request.value;
				return { configOptions: this.configOptions() };
			},
			prompt: request => {
				const prompt: FakePrompt = { request, response: Promise.withResolvers<PromptResponse>() };
				this.#pending.add(prompt);
				this.prompts.push(prompt);
				for (const waiter of this.#promptWaiters.splice(0)) {
					if (this.prompts.length >= waiter.count) waiter.resolve();
					else this.#promptWaiters.push(waiter);
				}
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
			},
		};
	}

	/** Resolve once at least `count` prompts have been received. */
	waitForPrompts(count = 1): Promise<void> {
		if (this.prompts.length >= count) return Promise.resolve();
		const waiter = Promise.withResolvers<void>();
		this.#promptWaiters.push({ count, resolve: waiter.resolve });
		return waiter.promise;
	}

	configOptions(): SessionConfigOption[] {
		return [
			{
				id: "mode",
				name: "Session Mode",
				type: "select",
				currentValue: this.#config.mode,
				options: ["ask", "accept-edits", "auto-approve"].map(value => ({ value, name: value })),
			},
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: this.#config.model,
				options: ["mistral-large-4-0", "mistral-5-0-flash"].map(value => ({ value, name: value })),
			},
			{
				id: "thinking",
				name: "Thinking",
				type: "select",
				currentValue: this.#config.thinking,
				options: ["low", "high", "max"].map(value => ({ value, name: value })),
			},
		];
	}

	modes(): SessionModeState {
		return {
			currentModeId: this.#config.mode,
			availableModes: ["ask", "accept-edits", "auto-approve"].map(id => ({ id, name: id })),
		};
	}

	update(update: SessionNotification["update"]): void {
		this.options.onUpdate({ sessionId: this.currentId, update });
	}

	text(text: string): void {
		this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
	}

	thinking(text: string): void {
		this.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
	}

	/** Simulate Vibe announcing and issuing an MCP tool call through the host bridge. */
	toolCall(name: string, args: Record<string, unknown>): Promise<McpToolOutput> {
		this.update({
			sessionUpdate: "tool_call",
			toolCallId: crypto.randomUUID(),
			title: `mcp_omp.${name}`,
			kind: "other",
			status: "in_progress",
			_meta: { tool_name: `mcp_omp.${name}` },
		});
		return this.options.onCall(name, args);
	}

	resolvePrompt(index: number, response: PromptResponse): void {
		this.prompts[index]!.response.resolve(response);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.#abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exits.resolve(0);
	}
}

class Harness {
	readonly transports: FakeVibe[] = [];
	readonly #transportWaiters: { count: number; resolve(fake: FakeVibe): void }[] = [];
	readonly timers: (VibeTimer & { delayMs: number; callback(): void; cancelled: boolean })[] = [];
	readonly schedule: VibeScheduler = (delayMs, callback) => {
		const timer = {
			delayMs,
			callback,
			cancelled: false,
			cancel: () => {
				timer.cancelled = true;
			},
		};
		this.timers.push(timer);
		return timer;
	};

	constructor() {}

	startTransport = async (options: VibeTransportOptions): Promise<VibeTransport> => {
		const fake = new FakeVibe(options);
		this.transports.push(fake);
		for (const waiter of this.#transportWaiters.splice(0)) {
			if (this.transports.length >= waiter.count) waiter.resolve(fake);
			else this.#transportWaiters.push(waiter);
		}
		return fake;
	};

	/** Resolve once the host has started its `index`-th transport. */
	waitForTransport(index = 0): Promise<FakeVibe> {
		const existing = this.transports[index];
		if (existing) return Promise.resolve(existing);
		const waiter = Promise.withResolvers<FakeVibe>();
		this.#transportWaiters.push({ count: index + 1, resolve: waiter.resolve });
		return waiter.promise;
	}

	host(options: VibeHostOptions = {}): VibeHost {
		return new VibeHost({
			startupTimeoutMs: 500,
			cancelTimeoutMs: 60,
			announcementTimeoutMs: 30,
			schedule: this.schedule,
			startTransport: this.startTransport,
			...options,
		});
	}

	writer(): StepWriter {
		return new StepWriter(model, new AssistantMessageEventStream());
	}

	async step(
		messages: readonly Message[],
		host: VibeHost,
		options: { tools?: Context["tools"]; systemPrompt?: string[]; reasoning?: "low" | "high" } = {},
	): Promise<AssistantMessage> {
		const writer = this.writer();
		const context = {
			messages,
			...(options.tools ? { tools: options.tools } : {}),
			...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
		} as Context;
		await host.step(model, context, { cwd: "/tmp", reasoning: options.reasoning }, writer);
		return writer.output;
	}
}

const cleanup: VibeHost[] = [];
afterEach(async () => {
	for (const host of cleanup.splice(0)) host.close();
});

function promptText(prompt: FakePrompt): string {
	return prompt.request.prompt
		.map(block => (block.type === "text" ? block.text : block.type === "image" ? "[image]" : ""))
		.join("\n");
}

function readResult(message: AssistantMessage, text: string): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("step emitted no tool call");
	return toolResultMessage(call.id, text, { toolName: call.name });
}

describe("VibeHost", () => {
	it("streams text, configures model/thinking/auto-approve, and sends the host system prompt", async () => {
		const harness = new Harness();
		const host = harness.host();
		cleanup.push(host);
		const step = harness.step([user("hi")], host, {
			systemPrompt: ["HOST SYSTEM"],
			reasoning: "low",
		});
		const fake = await harness.waitForTransport();
		await fake.waitForPrompts();
		expect(fake.newSessionRequests[0]!.mcpServers).toEqual([fake.mcpServer]);
		expect(fake.configCalls).toEqual([
			{ configId: "model", value: "mistral-5-0-flash" },
			{ configId: "thinking", value: "low" },
			{ configId: "mode", value: "auto-approve" },
		]);
		const blocks = fake.prompts[0]!.request.prompt;
		expect(blocks[0]).toMatchObject({ type: "text" });
		const firstText = blocks[0]!.type === "text" ? blocks[0]!.text : "";
		expect(firstText).toContain("HOST SYSTEM");
		expect(firstText).toContain("mcp_omp.");
		expect(promptText(fake.prompts[0]!)).toContain("hi");
		fake.thinking("pondering");
		fake.text("Hello!");
		fake.resolvePrompt(0, {
			stopReason: "end_turn",
			usage: { inputTokens: 1_000, outputTokens: 100, cachedReadTokens: 800, totalTokens: 1_100 },
		});
		const assistant = await step;
		expect(assistant.stopReason).toBe("stop");
		expect(
			assistant.content.map(block =>
				block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : block.type,
			),
		).toEqual(["pondering", "Hello!"]);
		expect(assistant.usage.input).toBe(200);
		expect(assistant.usage.cacheRead).toBe(800);
		expect(assistant.usage.output).toBe(100);
		expect(assistant.usage.totalTokens).toBe(1_100);
		expect(assistant.providerPayload).toMatchObject({ type: "vibeCli", conversationId: fake.currentId });
	});

	it("parks an MCP tool call and resumes the same turn with the next step's result", async () => {
		const harness = new Harness();
		const host = harness.host();
		cleanup.push(host);
		const first = harness.step([user("read a.txt")], host, { tools });
		const fake = await harness.waitForTransport();
		await fake.waitForPrompts();
		fake.text("Reading now.");
		const heldCall = fake.toolCall("read", { path: "a.txt" });
		const assistant = await first;
		expect(assistant.stopReason).toBe("toolUse");
		expect(assistant.content.at(-1)).toMatchObject({ type: "toolCall", name: "read", arguments: { path: "a.txt" } });

		const result = readResult(assistant, "file body");
		let resolved: McpToolOutput | undefined;
		void heldCall.then(output => {
			resolved = output;
			fake.text("Read complete.");
			fake.resolvePrompt(0, { stopReason: "end_turn" });
		});
		const second = await harness.step([user("read a.txt"), assistant, result], host, { tools });
		expect(await heldCall).toEqual({ content: [{ type: "text", text: "file body" }], isError: false });
		expect(resolved).toBeDefined();
		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([{ type: "text", text: "Read complete." }]);
		// The continuation settles the waiting MCP call instead of opening a second prompt.
		expect(fake.prompts).toHaveLength(1);
		expect(fake.sessions).toHaveLength(1);
	});

	it("replays the full transcript into a new conversation when the visible history diverges", async () => {
		const harness = new Harness();
		const host = harness.host();
		cleanup.push(host);
		const firstStep = harness.step([user("original request")], host);
		const fake = await harness.waitForTransport();
		await fake.waitForPrompts();
		fake.text("First answer.");
		fake.resolvePrompt(0, { stopReason: "end_turn" });
		const first = await firstStep;

		const secondStep = harness.step([user("edited request"), first, user("follow up")], host);
		await fake.waitForPrompts(2);
		expect(fake.sessions).toHaveLength(2);
		const replay = promptText(fake.prompts[1]!);
		expect(replay).toContain("<conversation-checkpoint>");
		expect(replay).toContain("edited request");
		expect(replay).toContain("First answer.");
		expect(replay).toContain("follow up");
		fake.text("Second answer.");
		fake.resolvePrompt(1, { stopReason: "end_turn" });
		const second = await secondStep;
		expect(second.stopReason).toBe("stop");
	});

	it("cancels a parked turn before sending a steering prompt with the late tool result", async () => {
		const harness = new Harness();
		const host = harness.host();
		cleanup.push(host);
		const first = harness.step([user("read a.txt")], host, { tools });
		const fake = await harness.waitForTransport();
		await fake.waitForPrompts();
		const heldCall = fake.toolCall("read", { path: "a.txt" });
		const assistant = await first;
		expect(assistant.stopReason).toBe("toolUse");

		const second = harness.step(
			[user("read a.txt"), assistant, readResult(assistant, "file body"), user("also explain")],
			host,
			{ tools },
		);
		// Cancelling the parked prompt lets Vibe accept the new prompt carrying the late result.
		await fake.waitForPrompts(2);
		expect((await heldCall).isError).toBe(true);
		const steering = promptText(fake.prompts[1]!);
		expect(steering).toContain("file body");
		expect(steering).toContain("also explain");
		fake.text("Explained.");
		fake.resolvePrompt(1, { stopReason: "end_turn" });
		expect((await second).content).toEqual([{ type: "text", text: "Explained." }]);
	});

	it("rejects an overlapping step without disturbing the active request", async () => {
		const harness = new Harness();
		const host = harness.host();
		cleanup.push(host);
		const first = harness.step([user("first")], host);
		const fake = await harness.waitForTransport();
		await fake.waitForPrompts();
		await expect(harness.step([user("second")], host)).rejects.toThrow(/already running/);
		expect(fake.closed).toBe(false);
		fake.text("first done");
		fake.resolvePrompt(0, { stopReason: "end_turn" });
		expect((await first).content).toEqual([{ type: "text", text: "first done" }]);
	});
});

describe("Vibe StepWriter", () => {
	it("maps Vibe's cache-inclusive prompt tokens to omp's uncached input", () => {
		const writer = new StepWriter(model, new AssistantMessageEventStream());
		writer.usage(4_000, { inputTokens: 2_000, outputTokens: 50, cachedReadTokens: 1_500, totalTokens: 2_050 });
		expect(writer.output.usage.input).toBe(500);
		expect(writer.output.usage.cacheRead).toBe(1_500);
		expect(writer.output.usage.output).toBe(50);
		expect(writer.output.usage.totalTokens).toBe(2_050);
		expect(writer.output.usage.contextTokens).toBe(4_000);
	});

	it("never lets cache reads exceed the reported input", () => {
		const writer = new StepWriter(model, new AssistantMessageEventStream());
		writer.usage(10, { inputTokens: 100, outputTokens: 5, cachedReadTokens: 150, totalTokens: 105 });
		expect(writer.output.usage.input).toBe(0);
		expect(writer.output.usage.cacheRead).toBe(150);
	});
});
