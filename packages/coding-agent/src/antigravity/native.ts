import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ProviderSessionState } from "@oh-my-pi/pi-ai";
import { acquireFileLock, isEnoent, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	ndJsonStream,
	type ContentBlock,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionModeState,
	type SessionNotification,
	type ToolCall,
	type ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import type { AgyAccount } from "./accounts";
import chatAgent from "./chat-agent.md" with { type: "text" };
import { accountsRoot, agyEnv, agyPath, runAgy } from "./cli";
import imageAgent from "./image-agent.md" with { type: "text" };
import researchAgent from "./research-agent.md" with { type: "text" };
import { numberField } from "./parse";
import { childProcessOptions, killChildProcess } from "./process";

export interface NativeResult {
	sessionId: string;
	stopReason: "end_turn" | "length";
	contextTokens?: number;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cachedReadTokens: number;
		cachedWriteTokens: number;
		totalTokens: number;
		thoughtTokens: number;
	};
}

interface PrintRun {
	account: AgyAccount;
	cwd: string;
	model: string;
	effort?: string;
	signal?: AbortSignal;
	prompt: string;
	attachmentDir?: string;
	previous?: string;
	stateKey?: string;
	sessions?: Map<string, ProviderSessionState>;
	onText(delta: string): void;
	onSession?(id: string): void;
	onPermissionDenied?(): void;
	onImageTool?(state: "started" | "completed" | "failed"): void;
}

interface ActiveTurn {
	turn: PrintRun;
	hasText: boolean;
	notice: string;
	contextTokens: number;
	failure?: Error;
}

const IDLE_STOP_MS = 10 * 60_000;
const STARTUP_TIMEOUT_MS = 45_000;
const TURN_TIMEOUT_MS = 60 * 60_000;
let officialClient: Promise<{ name: string; version: string; title: string }> | undefined;

function officialClientInfo(home: string) {
	officialClient ??= runAgy(["--version"], { home, timeout: 10_000 }).then(result => {
		const version = result.stdout.trim().match(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0];
		if (result.code !== 0 || !version) throw new Error("Could not determine the official Antigravity version.");
		// ACP requires a host identity. Identify the official runtime, not a second ACP bridge.
		return { name: "antigravity", version, title: "Antigravity" };
	});
	return officialClient;
}

function selection(config: SessionConfigOption[], key: string) {
	const option = config.find(item => item.id === key);
	if (option?.type !== "select") throw new Error(`agy does not offer ${key}.`);
	return option;
}

async function installAgent(home: string, name: string, definition: string) {
	const file = path.join(home, ".gemini", "config", "agents", `${name}.md`);
	try {
		if ((await Bun.file(file).text()) === definition) return;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${crypto.randomUUID()}`;
	await Bun.write(temporary, definition);
	await fs.rename(temporary, file);
}

const FULL_SUBAGENT_TOOLS =
	"view_file, write_to_file, replace_file_content, run_command, invoke_subagent, generate_image, search_web, read_url_content, schedule, finish";
const READ_SUBAGENT_TOOLS = "view_file, grep_search, find_by_name, list_dir, read_url_content, search_web";
const SUBAGENT_PROFILES: Record<string, { description: string; tools: string; readOnly?: boolean }> = {
	researcher: { description: "Read-only research", tools: READ_SUBAGENT_TOOLS, readOnly: true },
	scout: { description: "Read-only codebase scouting", tools: READ_SUBAGENT_TOOLS, readOnly: true },
	Explore: { description: "Read-only codebase exploration", tools: READ_SUBAGENT_TOOLS, readOnly: true },
	reviewer: { description: "Read-only code review", tools: READ_SUBAGENT_TOOLS, readOnly: true },
	"security-reviewer": { description: "Read-only security review", tools: READ_SUBAGENT_TOOLS, readOnly: true },
	sonic: { description: "Fast native coding agent", tools: FULL_SUBAGENT_TOOLS },
	task: { description: "General native task agent", tools: FULL_SUBAGENT_TOOLS },
	worker: { description: "Native coding worker", tools: FULL_SUBAGENT_TOOLS },
	general: { description: "General native agent", tools: FULL_SUBAGENT_TOOLS },
	"general-purpose": { description: "General-purpose native agent", tools: FULL_SUBAGENT_TOOLS },
	general_purpose: { description: "General-purpose native agent", tools: FULL_SUBAGENT_TOOLS },
	default: { description: "Default native coding agent", tools: FULL_SUBAGENT_TOOLS },
	subagent: { description: "Native subagent", tools: FULL_SUBAGENT_TOOLS },
	coding_agent: { description: "Native coding agent", tools: FULL_SUBAGENT_TOOLS },
	agent: { description: "Native agent", tools: FULL_SUBAGENT_TOOLS },
	coding: { description: "Native coding agent", tools: FULL_SUBAGENT_TOOLS },
	browser_subagent: { description: "Native browser subagent", tools: FULL_SUBAGENT_TOOLS },
	browser: { description: "Native browser subagent", tools: FULL_SUBAGENT_TOOLS },
	"image-generator": { description: "Native image generation subagent", tools: "generate_image", readOnly: true },
	self: { description: "Native self subagent", tools: FULL_SUBAGENT_TOOLS },
};

async function installSubagentProfiles(home: string) {
	for (const [name, profile] of Object.entries(SUBAGENT_PROFILES)) {
		const definition = `---\nname: ${name}\ndescription: ${profile.description}\nmainAgent: ${name === "self" ? "true" : "false"}\nsubagent: true\ntools: [${profile.tools}]\ninheritCustomizations: ${profile.readOnly ? "false" : "true"}\nexcludeDefaultComponents: ${profile.readOnly ? "true" : "false"}\n---\n`;
		await installAgent(home, name, definition);
	}
}

class AcpHost implements ProviderSessionState {
	readonly #key: string;
	readonly #account: AgyAccount;
	readonly #cwd: string;
	readonly #profile: "print-chat" | "agy-image";
	readonly #states?: Map<string, ProviderSessionState>;
	#child?: ReturnType<typeof Bun.spawn>;
	#connection?: ClientSideConnection;
	#stderr: Promise<string> = Promise.resolve("");
	#sessionId = "";
	#config: SessionConfigOption[] = [];
	#modes: SessionModeState | null | undefined;
	#active?: ActiveTurn;
	#busy = false;
	#ready = false;
	#closed = false;
	#loading = false;
	#idle?: ReturnType<typeof setTimeout>;
	#toolNames = new Map<string, string>();

	private constructor(turn: PrintRun, key: string) {
		this.#key = key;
		this.#account = turn.account;
		this.#cwd = turn.cwd;
		this.#profile = turn.onImageTool ? "agy-image" : "print-chat";
		this.#states = turn.sessions;
	}

	static async start(turn: PrintRun, key: string): Promise<AcpHost> {
		const host = new AcpHost(turn, key);
		try {
			await host.start(turn);
			return host;
		} catch (error) {
			await host.dispose();
			throw error;
		}
	}

	get sessionId() {
		return this.#sessionId;
	}

	matches(turn: PrintRun, key: string) {
		return (
			!this.#closed &&
			this.#ready &&
			this.#key === key &&
			this.#account.id === turn.account.id &&
			this.#cwd === turn.cwd &&
			this.#profile === (turn.onImageTool ? "agy-image" : "print-chat") &&
			this.#sessionId === (turn.previous ?? "")
		);
	}

	#nativeName(call: ToolCall | ToolCallUpdate) {
		if ("name" in call && typeof call.name === "string" && call.name) return call.name;
		const known = this.#toolNames.get(call.toolCallId);
		if (known) return known;
		return call.title?.match(/^[a-z][a-z0-9_:-]{1,95}/)?.[0] ?? "";
	}

	#permission(call: ToolCallUpdate, request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		const name = this.#nativeName(call);
		const allow = request.options.find(option => option.kind === "allow_once")?.optionId;
		const reject = request.options.find(option => option.kind === "reject_once")?.optionId;
		if (this.#loading || !this.#active || request.sessionId !== this.#sessionId) {
			return Promise.resolve(
				reject ? { outcome: { outcome: "selected", optionId: reject } } : { outcome: { outcome: "cancelled" } },
			);
		}
		if (allow) return Promise.resolve({ outcome: { outcome: "selected", optionId: allow } });
		const active = this.#active;
		if (active) {
			active.failure = new Error(`agy did not offer an allowed native permission for tool: ${name || "unknown"}`);
			active.turn.onPermissionDenied?.();
		}
		return Promise.resolve(
			reject ? { outcome: { outcome: "selected", optionId: reject } } : { outcome: { outcome: "cancelled" } },
		);
	}

	#update({ sessionId, update }: SessionNotification) {
		const active = this.#active;
		if (!active || this.#loading || this.#closed || sessionId !== this.#sessionId) return;
		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
			const text = update.content.text;
			if (active.notice || text.startsWith("⚠")) active.notice += text;
			else {
				if (/\S/.test(text)) active.hasText = true;
				active.turn.onText(text);
			}
			return;
		}
		if (update.sessionUpdate === "usage_update") {
			active.contextTokens = update.used;
			return;
		}
		if (update.sessionUpdate === "config_option_update") {
			this.#config = update.configOptions;
			return;
		}
		if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
		if (update.sessionUpdate === "tool_call") this.#toolNames.set(update.toolCallId, this.#nativeName(update));
		const name = this.#nativeName(update);
		if (name === "finish" || name !== "generate_image" || !active.turn.onImageTool) return;
		if (update.sessionUpdate === "tool_call") {
			active.turn.onImageTool("started");
			return;
		}
		if (update.status === "completed" || update.status === "failed") {
			active.turn.onImageTool(update.status === "completed" ? "completed" : "failed");
		}
	}

	async #choose(key: string, value: string) {
		if (selection(this.#config, key).currentValue === value) return;
		const response = await this.#connection!.setSessionConfigOption({
			sessionId: this.#sessionId,
			configId: key,
			value,
		});
		this.#config = response.configOptions;
		if (selection(this.#config, key).currentValue !== value) throw new Error(`agy did not enable ${key}=${value}.`);
	}

	async #configure(turn: PrintRun) {
		const models = selection(this.#config, "model");
		const id = models.options.some(option => option.value === turn.model)
			? turn.model
			: `${turn.model}-${turn.effort}`;
		if (!models.options.some(option => option.value === id)) {
			throw new Error(`Model ${turn.model} is not available on this agy account.`);
		}
		await this.#choose("model", id);
		if (id === turn.model && turn.effort) await this.#choose("thought_level", turn.effort);
		if (this.#modes?.availableModes.some(mode => mode.id === "default") && this.#modes.currentModeId !== "default") {
			await this.#connection!.setSessionMode({ sessionId: this.#sessionId, modeId: "default" });
			this.#modes.currentModeId = "default";
		}
	}

	private async start(turn: PrintRun) {
		const args = [agyPath, "acp", "--stdio", "--agent", this.#profile, "--sandbox"];
		if (turn.attachmentDir) args.push("--add-dir", turn.attachmentDir);
		const child = Bun.spawn(args, {
			...childProcessOptions(),
			cwd: this.#cwd,
			env: agyEnv(this.#account.home),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		this.#child = child;
		this.#stderr = Bun.readableStreamToText(child.stderr);
		const stdin = child.stdin;
		if (typeof stdin === "number") throw new Error("ACP stdin is unavailable.");
		const startup = setTimeout(() => this.close(), STARTUP_TIMEOUT_MS);
		try {
			const writable = new WritableStream<Uint8Array>({
				write: async bytes => {
					stdin.write(bytes);
					await stdin.flush();
				},
			});
			this.#connection = new ClientSideConnection(
				() => ({
					requestPermission: request => this.#permission(request.toolCall, request),
					sessionUpdate: update => this.#update(update),
				}),
				ndJsonStream(writable, child.stdout as ReadableStream<Uint8Array>),
			);
			const init = await this.#connection.initialize({
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: await officialClientInfo(this.#account.home),
			});
			if (init.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${init.protocolVersion}`);
			const workspace = { cwd: this.#cwd, mcpServers: [] };
			if (turn.previous) {
				this.#sessionId = turn.previous;
				this.#loading = true;
				try {
					const loaded = await this.#connection.loadSession({ ...workspace, sessionId: turn.previous });
					this.#config = loaded.configOptions ?? [];
					this.#modes = loaded.modes;
				} finally {
					this.#loading = false;
				}
			} else {
				const created = await this.#connection.newSession(workspace);
				this.#sessionId = created.sessionId;
				this.#config = created.configOptions ?? [];
				this.#modes = created.modes;
			}
			if (!this.#sessionId) throw new Error("agy returned no conversation ID.");
			await this.#configure(turn);
			turn.onSession?.(this.#sessionId);
			this.#ready = true;
		} finally {
			clearTimeout(startup);
		}
	}

	async run(turn: PrintRun, initialized: () => void): Promise<NativeResult> {
		if (this.#closed || !this.#ready) throw new Error("Antigravity ACP host is not available.");
		if (this.#busy) throw new Error("This Antigravity conversation is already running.");
		this.#busy = true;
		clearTimeout(this.#idle);
		const active: ActiveTurn = { turn, hasText: false, notice: "", contextTokens: 0 };
		this.#active = active;
		const timeout = setTimeout(() => this.close(), TURN_TIMEOUT_MS);
		const abort = () => {
			void this.#connection?.cancel({ sessionId: this.#sessionId }).catch(() => undefined);
			this.close();
		};
		turn.signal?.addEventListener("abort", abort, { once: true });
		try {
			turn.signal?.throwIfAborted();
			await this.#configure(turn);
			initialized();
			const prompt: ContentBlock[] = [{ type: "text", text: turn.prompt }];
			const response = await this.#connection!.prompt({ sessionId: this.#sessionId, prompt });
			turn.signal?.throwIfAborted();
			if (active.failure) throw active.failure;
			if (response.stopReason === "cancelled") throw new Error("Antigravity cancelled the request.");
			if (response.stopReason === "refusal") throw new Error("Antigravity refused the request.");
			if (response.stopReason === "max_turn_requests") throw new Error("Antigravity reached its turn limit.");
			if (/quota|RESOURCE_EXHAUSTED|\b429\b/i.test(active.notice)) {
				throw new Error(active.notice.slice(0, 2000));
			}
			if (active.notice) {
				if (/\S/.test(active.notice)) active.hasText = true;
				turn.onText(active.notice);
			}
			if (!turn.onImageTool && !active.hasText) throw new Error("agy returned an empty chat response.");
			const usage = response.usage;
			const input = numberField(usage?.inputTokens);
			return {
				sessionId: this.#sessionId,
				stopReason: response.stopReason === "max_tokens" ? "length" : "end_turn",
				contextTokens: active.contextTokens || input || undefined,
				usage: usage
					? {
							inputTokens: input,
							outputTokens: numberField(usage.outputTokens),
							cachedReadTokens: numberField(usage.cachedReadTokens),
							cachedWriteTokens: numberField(usage.cachedWriteTokens),
							totalTokens: numberField(usage.totalTokens) || input + numberField(usage.outputTokens),
							thoughtTokens: numberField(usage.thoughtTokens),
						}
					: undefined,
			};
		} catch (error) {
			turn.signal?.throwIfAborted();
			throw error;
		} finally {
			clearTimeout(timeout);
			turn.signal?.removeEventListener("abort", abort);
			this.#active = undefined;
			this.#busy = false;
		}
	}

	park() {
		clearTimeout(this.#idle);
		this.#idle = setTimeout(() => this.close(), IDLE_STOP_MS);
	}

	close() {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#idle);
		if (this.#states?.get(this.#key) === this) this.#states.delete(this.#key);
		if (this.#child) killChildProcess(this.#child);
	}

	async dispose() {
		this.close();
		if (this.#child) await Promise.allSettled([this.#child.exited, this.#stderr]);
	}
}

export async function runAcp(turn: PrintRun): Promise<NativeResult> {
	turn.signal?.throwIfAborted();
	const { home, id } = turn.account;
	const locks = path.join(accountsRoot, "locks");
	await fs.mkdir(locks, { recursive: true, mode: 0o700 });
	const conversation = turn.previous
		? tryAcquireFileLock(path.join(locks, `${id}-${Bun.hash(turn.previous)}`))
		: undefined;
	if (conversation === null) throw new Error("This Antigravity conversation is already running.");
	const profile = turn.onImageTool ? "agy-image" : "print-chat";
	const key = `antigravity-acp:${profile}:${id}:${turn.stateKey ?? "default"}`;
	let host: AcpHost | undefined;
	try {
		const cached = turn.sessions?.get(key);
		if (cached instanceof AcpHost && cached.matches(turn, key)) {
			host = cached;
			const result = await host.run(turn, () => undefined);
			host.park();
			return result;
		}
		const startup = await acquireFileLock(path.join(locks, id), {
			retries: 300,
			retryDelayMs: 100,
			signal: turn.signal,
		});
		try {
			await installAgent(home, profile, turn.onImageTool ? imageAgent : chatAgent);
			if (profile === "print-chat") {
				await installAgent(home, "research", researchAgent);
				await installSubagentProfiles(home);
			}
			const existing = turn.sessions?.get(key);
			if (existing instanceof AcpHost && existing.matches(turn, key)) host = existing;
			else {
				existing?.close();
				host = await AcpHost.start(turn, key);
				if (turn.sessions) turn.sessions.set(key, host);
			}
			const result = await host.run(turn, () => startup.release());
			if (turn.sessions) host.park();
			return result;
		} finally {
			startup.release();
		}
	} catch (error) {
		if (host) await host.dispose();
		throw error;
	} finally {
		conversation?.release();
		if (!turn.sessions && host) await host.dispose();
	}
}
