/**
 * Credential-free stand-in for the official Vibe ACP agent. It mirrors the
 * shapes Vibe 3.2.1 sends (config ids `mode`/`model`/`thinking`, permission
 * option ids, session close capability) and drives every client callback the
 * runner must scope or refuse.
 */
import * as path from "node:path";
import {
	type Agent,
	type AgentSideConnection,
	type PermissionOption,
	RequestError,
	type SessionConfigOption,
	type StopReason,
} from "@oh-my-pi/pi-utils/acp";

/** `stop:<reason>` ends the prompt at once with that (possibly non-standard) stop reason. */
export type FakeMode = "script" | "no-deepseek" | "surprise-deepseek" | "auth" | "hang" | `stop:${string}`;

/** Vibe's permission options for a plain approval (agent `_permission_options`). */
export const VIBE_PERMISSION_OPTIONS: PermissionOption[] = [
	{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
	{ optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
	{ optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" },
	{ optionId: "reject_once", name: "Deny", kind: "reject_once" },
];

/** What the fake observed; the script mode reports it as its final message. */
export interface FakeLog {
	cwd?: string;
	clientName?: string;
	terminalCapability?: boolean;
	modelSets: string[];
	permissions: Record<string, string>;
	fs: Record<string, string>;
	closed: boolean;
	cancelled: boolean;
	/** Hooks an in-process test awaits instead of sleeping. */
	onPrompt?: () => void;
	onCancel?: () => void;
}

function configOptions(model: string, withDeepSeek: boolean): SessionConfigOption[] {
	return [
		{
			id: "mode",
			name: "Mode",
			type: "select",
			currentValue: "accept-edits",
			options: [{ value: "accept-edits", name: "Accept edits" }],
		},
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: model,
			options: [
				{ value: "mistral-medium-latest", name: "Mistral Medium" },
				...(withDeepSeek ? [{ value: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash" }] : []),
			],
		},
		{
			id: "thinking",
			name: "Thinking",
			category: "thought_level",
			type: "select",
			currentValue: "off",
			options: [{ value: "off", name: "Off" }],
		},
	];
}

async function outcome(task: Promise<unknown>): Promise<string> {
	try {
		await task;
		return "ok";
	} catch (error) {
		return error instanceof RequestError ? `error ${error.code}` : "error";
	}
}

/** Builds the fake agent bound to `conn`; `log` collects what the client did. */
export function fakeAgent(conn: AgentSideConnection, mode: FakeMode, log: FakeLog, pidFile?: string): Agent {
	let model = "mistral-medium-latest";
	const withDeepSeek = mode !== "no-deepseek";
	return {
		initialize: params => {
			log.clientName = params.clientInfo?.name;
			log.terminalCapability = params.clientCapabilities?.terminal;
			return {
				protocolVersion: 1,
				agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: "3.2.1" },
				agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
				authMethods: [],
			};
		},
		newSession: params => {
			if (mode === "auth") throw new RequestError(-32000, "Missing API key for mistral provider.");
			log.cwd = params.cwd;
			if (mode === "surprise-deepseek") {
				Bun.sleep(5).then(() =>
					conn.sessionUpdate({
						sessionId: "fake-session",
						update: { sessionUpdate: "config_option_update", configOptions: configOptions(model, true) },
					}),
				);
			}
			return {
				sessionId: "fake-session",
				configOptions: configOptions(model, withDeepSeek && mode !== "surprise-deepseek"),
			};
		},
		setSessionConfigOption: params => {
			if (params.configId !== "model" || typeof params.value !== "string") {
				throw RequestError.invalidParams(undefined, "unsupported config option");
			}
			log.modelSets.push(params.value);
			model = params.value;
			return { configOptions: configOptions(model, withDeepSeek) };
		},
		closeSession: () => {
			log.closed = true;
			return {};
		},
		cancel: () => {
			log.cancelled = true;
			log.onCancel?.();
		},
		prompt: async ({ sessionId }) => {
			log.onPrompt?.();
			if (mode.startsWith("stop:")) {
				// Deliberately outside the StopReason union: the client must refuse what it does not know.
				const stopReason = mode.slice("stop:".length) as StopReason;
				return { stopReason };
			}
			if (mode === "hang") {
				// Grandchildren for the process-tree test: one in the agent's group, one in its own session.
				if (pidFile) {
					const inGroup = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });
					const ownSession = Bun.spawn(["sleep", "300"], {
						stdio: ["ignore", "ignore", "ignore"],
						detached: true,
					});
					await Bun.write(pidFile, `${inGroup.pid} ${ownSession.pid}`);
				}
				return Promise.withResolvers<never>().promise;
			}
			const root = log.cwd ?? "/";
			await conn.sessionUpdate({
				sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } },
			});
			await conn.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "t-exec",
					title: "bash ls",
					kind: "execute",
					status: "pending",
				},
			});
			await conn.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "t-read",
					title: "read notes",
					kind: "read",
					status: "pending",
					locations: [{ path: path.join(root, "notes.txt") }],
				},
			});
			for (const toolCallId of ["t-exec", "t-read"]) {
				const response = await conn.requestPermission({
					sessionId,
					toolCall: { toolCallId },
					options: VIBE_PERMISSION_OPTIONS,
				});
				log.permissions[toolCallId] =
					response.outcome.outcome === "selected" ? response.outcome.optionId : response.outcome.outcome;
			}
			log.fs.readInside = await outcome(
				conn.readTextFile({ sessionId, path: path.join(root, "notes.txt"), line: 2, limit: 1 }),
			);
			log.fs.readOutside = await outcome(conn.readTextFile({ sessionId, path: "/etc/hostname" }));
			log.fs.readEscape = await outcome(
				conn.readTextFile({ sessionId, path: path.join(root, "escape", "secret.txt") }),
			);
			log.fs.writeInside = await outcome(
				conn.writeTextFile({ sessionId, path: path.join(root, "out", "result.txt"), content: "written" }),
			);
			log.fs.writeOutside = await outcome(
				conn.writeTextFile({ sessionId, path: path.join(root, "..", "outside.txt"), content: "x" }),
			);
			log.fs.terminal = await outcome(conn.createTerminal({ sessionId, command: "ls" }));
			await conn.sessionUpdate({
				sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
			});
			return { stopReason: "end_turn", usage: { totalTokens: 3, inputTokens: 2, outputTokens: 1 } };
		},
	};
}

/** Fresh log. */
export function emptyLog(): FakeLog {
	return { modelSets: [], permissions: {}, fs: {}, closed: false, cancelled: false };
}
