/**
 * Official Mistral Vibe (`vibe-acp`) on the shared ACP lifecycle host. omp's
 * tools reach Vibe as one session-scoped stdio MCP server named `omp`; Vibe's
 * own tools are disabled through its documented `enabled_tools` setting, and
 * any tool it still starts that is not omp's stops the step.
 */
import { createHash } from "node:crypto";
import { $which, isRecord } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	type ContentBlock,
	ndJsonStream,
	RequestError,
	type SessionConfigOption,
	type ToolCall,
} from "@oh-my-pi/pi-utils/acp";
import { ProviderHttpError } from "../../error/classes";
import {
	type AcpConfigureRequest,
	AcpHost,
	type AcpHostOptions,
	type AcpHostProfile,
	type AcpTransportOptions,
	type AgyTransport,
} from "../antigravity-cli/host";
import { VibeMcpServer } from "./mcp-server";

const LABEL = "Mistral Vibe";
/** Vibe's default MCP `tool_timeout_sec`; session-supplied servers cannot change it. */
const TOOL_DEADLINE_MS = 60_000;
const HOLD_LIMIT_MS = 50_000;
/** How long a model missing from session/new's catalog may take to appear in a config_option_update. */
const MODEL_READY_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const SERVER_NAME = "omp";
const TOOL_PREFIX = `${SERVER_NAME}_`;
// Vibe error codes (vibe/acp/exceptions.py).
const UNAUTHENTICATED = -32000;
const RATE_LIMITED = -31001;
const CREDENTIAL_UNAVAILABLE = -31009;

/** Where a Vibe step ran; the payload `streamVibeAcp` reads back to find a retained host. */
export interface VibeAcpPayload {
	type: "vibeAcp";
	/** Vibe ACP session the step ran in. */
	conversationId: string;
	/** Structural digest of the transcript through this message. */
	digest: string;
}

/** One Vibe ACP process plus its conversation; retain it between tool steps. */
export class VibeHost extends AcpHost {
	constructor(options: AcpHostOptions = {}) {
		super(VIBE_PROFILE, options);
	}
}

const VIBE_PROFILE: AcpHostProfile = {
	label: LABEL,
	toolDeadlineMs: TOOL_DEADLINE_MS,
	holdLimitMs: HOLD_LIMIT_MS,
	startTransport: startVibeTransport,
	clientInfo: { name: "omp-vibe-acp", title: "oh-my-pi Vibe ACP provider", version: "1" },
	// No fs, terminal or elicitation: Vibe gets no client-side tools and disables interactive ones.
	clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
	// Vibe drops session `_meta`, so the system prompt leads a fresh session's first prompt.
	systemBlock: system => ({
		type: "text",
		text:
			`<system>\n${system}\n</system>\n` +
			"<tool-policy>Use only tools whose names start with omp_ for reading, writing, editing, " +
			"searching and command execution. Vibe-native file, shell, fetch, search and subagent " +
			"tools are unavailable; a call to one is rejected.</tool-policy>",
	}),
	configure: configureVibe,
	announcedTool: vibeToolName,
	// ACP's noninteractive session leaves its read-only skill loader enabled even
	// when the profile allowlist excludes it. Never grant shell, file, or subagent tools.
	nativeTool: update => (update._meta?.tool_name === "skill" ? "skill" : undefined),
	rejectNativeTools: true,
	textNotices: false,
	mcpImages: true,
	steerLiveTurn: false,
	preparePrompt: guardCommands,
	payload: (conversationId, digest) => ({ type: "vibeAcp", conversationId, digest }) satisfies VibeAcpPayload,
	mapError: mapVibeError,
};

/**
 * Host tool named by a Vibe `tool_call`: `_meta.tool_name` is `<server>_<tool>` for MCP tools.
 * Updates without a tool name (context compaction) announce nothing; any other named tool is Vibe's own.
 */
export function vibeToolName(update: ToolCall): string | undefined {
	const name = update._meta?.tool_name;
	if (typeof name !== "string") return undefined;
	// `mcp_omp.read` is the ACP harness's qualified display name; `omp_read`
	// appears in older/cacheless forms. Both refer to the same host tool.
	if (name.startsWith("mcp_omp.")) return name.slice("mcp_omp.".length);
	if (name.startsWith(TOOL_PREFIX)) return name.slice(TOOL_PREFIX.length);
	return undefined;
}

/** Vibe runs `/command` and `$skill` prompts as its own commands; plain input must not start like one. */
function guardCommands(blocks: ContentBlock[]): ContentBlock[] {
	const first = blocks.find(block => block.type === "text");
	if (first?.type !== "text" || !/^\s*[/$]/.test(first.text)) return blocks;
	return [{ type: "text", text: "User message:" }, ...blocks];
}

/** Lowercase alphanumerics only: `DeepSeek V4.1 Flash` and `deepseek-v4-1-flash` share a key. */
function modelKey(value: string): string {
	return value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");
}

type ModelSelection =
	| { status: "active" | "set"; value: string }
	| { status: "unavailable" | "ambiguous" | "unsupported"; offered: string[] };

/**
 * The `model` option value for `requested`: an exact value, then a value or display name
 * with the same normalized key, then a unique prefix match (a dated alias). Several matches
 * are ambiguous, never guessed; nothing else is ever substituted.
 */
export function selectVibeModel(
	options: readonly SessionConfigOption[] | null | undefined,
	requested: string,
): ModelSelection {
	const option = options?.find(candidate => candidate.id === "model");
	if (option?.type !== "select") return { status: "unsupported", offered: [] };
	const values = option.options;
	const offered = values.map(choice => choice.value);
	const pick = (value: string): ModelSelection => ({
		status: value === option.currentValue ? "active" : "set",
		value,
	});
	if (offered.includes(requested)) return pick(requested);
	const key = modelKey(requested);
	if (!key) return { status: "unavailable", offered };
	const keyed = values.filter(choice => modelKey(choice.value) === key || modelKey(choice.name) === key);
	const matches =
		keyed.length > 0
			? keyed
			: values.filter(choice => modelKey(choice.value).startsWith(key) || modelKey(choice.name).startsWith(key));
	if (matches.length === 1) return pick(matches[0]!.value);
	return { status: matches.length > 1 ? "ambiguous" : "unavailable", offered };
}

function currentValue(options: readonly SessionConfigOption[] | null | undefined, id: string): string | undefined {
	const option = options?.find(candidate => candidate.id === id);
	return option?.type === "select" ? option.currentValue : undefined;
}

/**
 * Selects the requested model, waiting a bounded time for a catalog that arrives after
 * session/new, then its `thinking` level. Nothing is set when the value is already current:
 * Vibe persists both settings to its config home.
 */
async function configureVibe(request: AcpConfigureRequest): Promise<void> {
	const requested = request.model.id;
	const ready = (options: SessionConfigOption[] | undefined) => {
		const status = selectVibeModel(options, requested).status;
		return status === "active" || status === "set";
	};
	const options = (await request.awaitOptions(ready, MODEL_READY_TIMEOUT_MS)) ?? request.options();
	const selection = selectVibeModel(options, requested);
	if (!("value" in selection)) {
		const offered = selection.offered.slice(0, 16).join(", ") || "none";
		throw new Error(`${LABEL} model ${requested} is ${selection.status}; offered: ${offered}`);
	}
	if (selection.status === "set") {
		const after = await request.set("model", selection.value);
		const active = currentValue(after, "model");
		if (active !== selection.value)
			throw new Error(`${LABEL} kept model ${active ?? "unknown"} after selecting ${selection.value}`);
	}
	const effort = request.effort;
	if (!effort) return;
	const thinking = request.options()?.find(candidate => candidate.id === "thinking");
	if (thinking?.type !== "select" || thinking.currentValue === effort) return;
	if (!thinking.options.some(choice => choice.value === effort)) return;
	await request.set("thinking", effort);
}

/** 429 for exhausted allowance (so omp falls back), a sign-in hint for missing credentials. */
export function mapVibeError(error: unknown): Error {
	if (!(error instanceof RequestError)) return error instanceof Error ? error : new Error(String(error));
	const data = isRecord(error.data) ? error.data : {};
	switch (error.code) {
		case RATE_LIMITED: {
			const headers = new Headers();
			const resetAt = typeof data.resetAt === "string" ? Date.parse(data.resetAt) : Number.NaN;
			if (Number.isFinite(resetAt))
				headers.set("retry-after", String(Math.max(0, Math.ceil((resetAt - Date.now()) / 1000))));
			const code = typeof data.reason === "string" ? data.reason : "rate_limited";
			return new ProviderHttpError(`${LABEL} rate limited: ${error.message}`, 429, { code, headers, cause: error });
		}
		case CREDENTIAL_UNAVAILABLE:
			return new ProviderHttpError(`${LABEL} could not check its sign-in: ${error.message}`, 503, {
				code: "credential_unavailable",
				cause: error,
			});
		case UNAUTHENTICATED:
			return new Error(`${LABEL} is not signed in for vibe-acp: ${error.message}`);
		default:
			return error;
	}
}

/**
 * Spawns the official `vibe-acp` (`OMP_VIBE_ACP_AGENT` or the one on PATH) with the inherited
 * environment minus any Mistral credential. Environment tool filters are hints only: this ACP
 * build does not apply them, so host-side permission/host-tool policy is authoritative.
 */
async function startVibeTransport(options: AcpTransportOptions): Promise<AgyTransport> {
	const binary = Bun.env.OMP_VIBE_ACP_AGENT || $which("vibe-acp");
	if (!binary) throw new Error(`${LABEL} needs vibe-acp on PATH (or OMP_VIBE_ACP_AGENT)`);
	const nc = $which("nc");
	if (!nc) throw new Error(`${LABEL} needs nc (netcat) on PATH for its tool bridge`);
	options.signal.throwIfAborted();
	let close: (() => void) | undefined;
	// A call whose pooled connection dropped can never be answered; stop the process.
	const server = new VibeMcpServer(options.tools, options.onCall, () => close?.());
	try {
		// Authentication belongs to the child launcher; an ambient key must not
		// let the parent or another tool inherit the Vibe credential.
		const childEnv: Record<string, string | undefined> = { ...Bun.env };
		delete childEnv.MISTRAL_API_KEY;
		delete childEnv.MISTRAL_API_KEYS;
		childEnv.VIBE_ENABLED_TOOLS = JSON.stringify([`${TOOL_PREFIX}*`]);
		childEnv.VIBE_DISABLED_TOOLS = JSON.stringify([
			"skill",
			"bash",
			"read_file",
			"write_file",
			"edit",
			"grep",
			"glob",
			"task",
			"web_search",
			"fetch",
		]);
		const child = Bun.spawn([binary], {
			cwd: options.cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
			detached: process.platform !== "win32",
			env: childEnv,
		});
		const signalGroup = (signal: NodeJS.Signals) => {
			try {
				if (process.platform === "win32") child.kill(signal);
				else process.kill(-child.pid, signal);
			} catch {
				// Already gone.
			}
		};
		let closed = false;
		close = () => {
			if (closed) return;
			closed = true;
			server.close();
			// Graceful first; the group kill also ends stdio MCP helpers Vibe spawned.
			signalGroup("SIGTERM");
			setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS).unref();
		};
		try {
			const input = new WritableStream<Uint8Array>({
				write: async chunk => {
					child.stdin.write(chunk);
					await child.stdin.flush();
				},
				close: async () => {
					await child.stdin.end();
				},
			});
			const connection = new ClientSideConnection(
				() => ({
					requestPermission: options.onPermission,
					sessionUpdate: options.onUpdate,
					// `_session/retrying` and `_config/changed` are informational.
					extNotification: () => undefined,
				}),
				ndJsonStream(input, child.stdout),
			);
			const toolset = createHash("sha256").update(JSON.stringify(options.tools)).digest("hex").slice(0, 16);
			return {
				connection,
				exited: child.exited,
				close,
				mcpServers: [
					{
						name: SERVER_NAME,
						command: nc,
						args: ["127.0.0.1", String(server.port)],
						// Distinct per tool set so Vibe's descriptor cache never serves a stale list.
						env: [{ name: "OMP_VIBE_TOOLSET", value: toolset }],
					},
				],
			};
		} catch (error) {
			close();
			throw error;
		}
	} catch (error) {
		server.close();
		throw error;
	}
}
