/**
 * The `agy acp` subprocess and agy's notice grammar, shared by the chat host
 * ({@link ./host}) and Antigravity image generation (`images/antigravity-cli`).
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	ndJsonStream,
	RequestError,
	type SessionConfigOption,
	type SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { ProviderHttpError } from "../../error/classes";
import agentDefinition from "./agent.md" with { type: "text" };
import { agyGeminiDir, resolveInstalledAgyBinary } from "./binary";
import { deleteConversation } from "./conversation-store";
import { agyCredentialEnv, agyCredentialKey, stageAgyCredentials } from "./credentials";

/** Agent definition name shared by chat and account model discovery. */
export const AGY_BRIDGE_AGENT = "bridge";

/** agy ≥1.5.14 retries silently and ends a turn whose retries all failed with one "⚠ <error>" line. */
export const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
const QUOTA_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b[Qq]uota reached\b/;

/**
 * The quota detail of an agy notice matched by `notice`: a retry notice such as
 * "⚠ API error (attempt 7): RESOURCE_EXHAUSTED (code 429): …" or a {@link FINAL_NOTICE}
 * such as "⚠ Individual quota reached. … Resets in 124h22m23s.".
 */
export function quotaNotice(notice: RegExp, text: string): string | undefined {
	const detail = notice.exec(text)?.[1]?.trim();
	return detail && QUOTA_EXHAUSTED.test(detail) ? detail : undefined;
}

/** The 429 that lets omp rotate credentials or fall back on an exhausted agy account. */
export function rateLimitError(detail: string): ProviderHttpError {
	return new ProviderHttpError(`Antigravity CLI rate limited: ${detail}`, 429, { code: "RESOURCE_EXHAUSTED" });
}

/** The 401 that lets chat retries and `withAuth` refresh or rotate a rejected agy sign-in. */
export function mapAgyError(error: unknown): Error {
	if (error instanceof RequestError && /not logged in|unauthenticated|authentication required/i.test(error.message)) {
		return new ProviderHttpError("Antigravity CLI is not signed in. Run /login and choose Antigravity CLI.", 401, {
			cause: error,
		});
	}
	return error instanceof Error ? error : new Error(String(error));
}

/** One `agy acp` launch in an omp-owned `--gemini-dir`. */
export interface AgyAcpLaunch {
	binary: string;
	/** Agent definition under `<geminiDir>/config/agents` (see {@link writeAgentDefinition}). */
	agent: string;
	geminiDir: string;
	cwd: string;
	/** Flags after the launch's own, such as the chat host's `--ide-mcp-port`. */
	args?: readonly string[];
	onUpdate(notification: SessionNotification): void;
}

/** A running `agy acp`; `close` kills it and is idempotent. */
export interface AgyAcpProcess {
	connection: ClientSideConnection;
	exited: Promise<number>;
	close(): void;
}

/**
 * Spawn `agy acp` on file-based credentials with self-update off. Every tool
 * runs without asking (`--dangerously-skip-permissions`), so a permission
 * request that still arrives is cancelled.
 */
export function spawnAgyAcp(launch: AgyAcpLaunch): AgyAcpProcess {
	const child = Bun.spawn(
		[
			launch.binary,
			"acp",
			"--agent",
			launch.agent,
			"--gemini-dir",
			launch.geminiDir,
			...(launch.args ?? []),
			"--dangerously-skip-permissions",
		],
		{
			cwd: launch.cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
			env: { ...Bun.env, ...agyCredentialEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
		},
	);
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		child.kill("SIGKILL");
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
				requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: launch.onUpdate,
			}),
			ndJsonStream(input, child.stdout),
		);
		return { connection, exited: child.exited, close };
	} catch (error) {
		close();
		throw error;
	}
}

/** Install agent `name` into `geminiDir`, rewriting it only when its text changed. */
export async function writeAgentDefinition(geminiDir: string, name: string, definition: string): Promise<void> {
	const file = Bun.file(path.join(geminiDir, "config", "agents", `${name}.md`));
	if ((await file.exists()) && (await file.text()) === definition) return;
	await Bun.write(file, definition);
}

/** Extract the advertised `model` select option values, or `undefined` when no model roster was reported. */
export function modelValues(options: SessionConfigOption[] | null | undefined): string[] | undefined {
	const option = options?.find(candidate => candidate.id === "model");
	return option?.type === "select" ? option.options.map(choice => choice.value) : undefined;
}

/**
 * Query an account's advertised ACP `model` option values via a one-shot `agy acp` session.
 * Returns `undefined` when no `agy` binary is installed or when `session/new` omits the `model`
 * select option, distinguishing an unknown roster from an explicit empty one (`[]`).
 */
export async function listAntigravityCliModels(apiKey: string, signal?: AbortSignal): Promise<string[] | undefined> {
	signal?.throwIfAborted();
	const binary = await resolveInstalledAgyBinary();
	if (!binary) return undefined;
	signal?.throwIfAborted();
	const geminiDir = path.join(agyGeminiDir(), agyCredentialKey(apiKey));
	await stageAgyCredentials(apiKey, geminiDir);
	await writeAgentDefinition(geminiDir, AGY_BRIDGE_AGENT, agentDefinition);
	signal?.throwIfAborted();
	const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-models-"));
	let agy: AgyAcpProcess | undefined;
	let conversationId: string | undefined;
	const { promise: abortPromise, reject: abortReject } = Promise.withResolvers<never>();
	abortPromise.catch(() => undefined);
	const abort = () => {
		agy?.close();
		abortReject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
	};
	try {
		signal?.throwIfAborted();
		agy = spawnAgyAcp({
			binary,
			agent: AGY_BRIDGE_AGENT,
			geminiDir,
			cwd: workDir,
			onUpdate: () => undefined,
		});
		signal?.addEventListener("abort", abort, { once: true });
		signal?.throwIfAborted();
		await Promise.race([
			agy.connection.initialize({
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: AGY_BRIDGE_AGENT, title: "Host model discovery", version: "1" },
			}),
			abortPromise,
		]);
		signal?.throwIfAborted();
		const session = await Promise.race([agy.connection.newSession({ cwd: workDir, mcpServers: [] }), abortPromise]);
		conversationId = session.sessionId;
		signal?.throwIfAborted();
		return modelValues(session.configOptions);
	} catch (error) {
		signal?.throwIfAborted();
		throw mapAgyError(error);
	} finally {
		signal?.removeEventListener("abort", abort);
		agy?.close();
		if (agy) await agy.exited.catch(() => undefined);
		await Promise.all([
			fs.rm(workDir, { recursive: true, force: true }),
			conversationId
				? deleteConversation(geminiDir, conversationId).catch(error =>
						logger.debug("Antigravity CLI discovery cleanup failed", { error: String(error) }),
					)
				: undefined,
		]);
	}
}
