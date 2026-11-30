/**
 * An OpenAI-compatible chat server for subagent runs that cross into worker threads: a worker's model registry finds
 * it through `models.yml` (a worker's mirror of main's registry reads that file again), so no spy has to reach into
 * the worker. A run's own turns (their system prompt carries {@link FakeChatServer.marker}) are answered `pong`,
 * except one whose last user message carries {@link FakeChatServer.holdTask}: that request is held until it is
 * aborted or the server stops. Every other request (a task label, a side request) is answered `pong`.
 */
import * as path from "node:path";

const RUN_ID = Bun.randomUUIDv7("hex");

interface ChatMessage {
	role: string;
	content?: unknown;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function isChatMessage(value: unknown): value is ChatMessage {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "role") === "string";
}

/** The streamed chat completion of one text reply. */
function textReply(text: string): string {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const frames = [
		{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
	];
	return `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

export class FakeChatServer {
	/** The model selector of the server's one model. */
	static readonly MODEL = "fake/fake-model";
	/** Put in a run's system prompt: only such a run's turns can be held. */
	readonly marker = `omp-test-agent-${RUN_ID}`;
	/** A task whose run's first turn is held. */
	readonly holdTask = `omp-test-hold-${RUN_ID}`;
	readonly #server: Bun.Server<undefined>;
	readonly #releases: Array<() => void> = [];
	#held = Promise.withResolvers<void>();

	constructor() {
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.#fetch(request) });
	}

	/** Resolves once a request is held. */
	held(): Promise<void> {
		return this.#held.promise;
	}

	/** Write the `models.yml` that names this server's model into `agentDir`; returns its path. */
	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${this.#server.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: fake-model",
				"        name: Fake Model",
				"        reasoning: false",
				"        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
				"",
			].join("\n"),
		);
		return file;
	}

	/** Answer every held request and stop serving. */
	stop(): void {
		for (const release of this.#releases.splice(0)) release();
		this.#server.stop(true);
	}

	async #fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body: unknown = await request.json();
		const rawMessages: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "messages") : [];
		const messages = Array.isArray(rawMessages) ? rawMessages.filter(isChatMessage) : [];
		const lastUser = messages.findLast(message => message.role === "user");
		const system = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		if (system.includes(this.marker) && lastUser && messageText(lastUser.content).includes(this.holdTask)) {
			const released = Promise.withResolvers<void>();
			this.#releases.push(released.resolve);
			request.signal.addEventListener("abort", () => released.resolve(), { once: true });
			this.#held.resolve();
			await released.promise;
		}
		return new Response(textReply("pong"), { headers: { "content-type": "text/event-stream" } });
	}
}
