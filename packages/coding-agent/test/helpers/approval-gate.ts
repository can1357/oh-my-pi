import { vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type EvalPreludeDefinition, invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval";
import {
	type ExtensionApprovalAnswer,
	type ExtensionApprovalPrompt,
	type ExtensionFactory,
	ExtensionRunner,
	ExtensionToolWrapper,
	type ExtensionUIContext,
	loadExtensionFromFactory,
	type ToolApprovalResolvedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { deobfuscateToolArguments, obfuscateToolArguments } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type {
	ApprovalReview,
	ApprovalReviewer,
	ReviewableApproval,
} from "@oh-my-pi/pi-coding-agent/tools/approval-review";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { noopContextActions, noopExtensionActions } from "./sdk-bare-session";

/** A reviewer that concludes `review`, once `until` resolves; `started` resolves to the signal of its first review. */
export function scriptedReviewer(
	review: ApprovalReview,
	{ mode = "always-ask", until }: { mode?: ApprovalMode; until?: Promise<void> } = {},
) {
	const requests: ReviewableApproval[] = [];
	const { promise: started, resolve: start } = Promise.withResolvers<AbortSignal>();
	const commit = vi.fn(() => review);
	const prepare: ApprovalReviewer["prepare"] = async (request, _prompt, signal) => {
		requests.push(request);
		start(signal);
		await until;
		return commit;
	};
	return { mode, prepare, requests, started, commit };
}

/** Tool secrets that hide `value`, and the token shown in its place. */
export function masking(value: string) {
	const obfuscator = new SecretObfuscator([], "approval-gate-test");
	const token = obfuscator.registerNamedSecret("value", value);
	const toolSecrets: NonNullable<AgentToolContext["toolSecrets"]> = {
		prepareArguments: args => deobfuscateToolArguments(obfuscator, args),
		sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
		sanitizeText: text => obfuscator.obfuscate(text),
		transformResult: result => result,
		deliverUpdate: (update, _name, deliver) => deliver(update),
	};
	return { token, toolSecrets };
}

/** Tool context of a call the model's provider wants a person to check. */
export const safetyCheck = {
	toolCall: { toolCalls: [], providerMetadata: { type: "computer", pendingSafetyChecks: [{ id: "check" }] } },
} as unknown as Partial<AgentToolContext>;

/** The error message `call` fails with, or "" once it ran. */
export function refusal(call: Promise<unknown>): Promise<string> {
	return call.then(() => "").catch((error: Error) => error.message);
}

export interface ApprovalGateOptions {
	reviewer?: ApprovalReviewer;
	/** `tools.approvalMode` is `always-ask` unless set here. */
	settings?: Settings | Record<string, unknown>;
	/** What the person answers in the dialog; omit where nobody can be asked. */
	person?: ExtensionApprovalAnswer | (() => ExtensionApprovalAnswer);
	/** The session's one extension; with it, `resolved` lists the `tool_approval_resolved` events sent. */
	extension?: ExtensionFactory;
	/** Changes to the exec-tier tool `probe` that `run` calls. */
	tool?: Partial<AgentTool>;
	session?: SessionManager;
}

type CallOptions = Partial<AgentToolContext> & { tool?: Tool; signal?: AbortSignal };
type PreludeOptions = Partial<EvalPreludeDefinition> & Pick<AgentToolContext, "toolSecrets">;

/** One session's real approval gate: extension runner, broker and tool wrapper over an in-memory transcript. */
export async function approvalGate({
	reviewer,
	settings: config,
	person,
	extension,
	tool,
	session = SessionManager.inMemory("/work"),
}: ApprovalGateOptions = {}) {
	const settings =
		config instanceof Settings ? config : Settings.isolated({ "tools.approvalMode": "always-ask", ...config });
	const cwd = session.getCwd();
	const runtime = new ExtensionRuntime();
	const resolved: ToolApprovalResolvedEvent[] = [];
	const listening: ExtensionFactory = pi => {
		pi.on("tool_approval_resolved", event => void resolved.push(structuredClone(event)));
		return extension?.(pi);
	};
	const extensions = extension ? [await loadExtensionFromFactory(listening, cwd, new EventBus(), runtime)] : [];
	// No tool here reads a model.
	const modelRegistry = {} as ModelRegistry;
	const runner = new ExtensionRunner(extensions, runtime, cwd, session, modelRegistry);
	const dialogs: ExtensionApprovalPrompt[] = [];
	const ui = {
		approve: async (prompt: ExtensionApprovalPrompt) => {
			dialogs.push(prompt);
			return typeof person === "function" ? person() : person;
		},
	} as unknown as ExtensionUIContext;
	runner.initialize(noopExtensionActions(), noopContextActions(), undefined, person && ui);
	runner.approvalReviewer = reviewer;
	const context = {
		sessionManager: session,
		modelRegistry,
		settings,
		ui,
		hasUI: person !== undefined,
		approvalBroker: runner.approvalBroker,
	} as unknown as AgentToolContext;
	const ran: unknown[] = [];
	const execute = async (args: unknown) => {
		ran.push(args);
		return { content: [{ type: "text" as const, text: "ran" }] };
	};
	const probe: AgentTool = {
		name: "probe",
		label: "probe",
		description: "probe",
		parameters: {} as never,
		approval: "exec",
		formatApprovalDetails: args => [JSON.stringify(args)],
		execute: (_id, args) => execute(args),
		...tool,
	};
	let calls = 0;
	return {
		runner,
		session,
		settings,
		resolved,
		/** Prompts the person was shown. */
		dialogs,
		/** Arguments of every `probe` and prelude call that executed. */
		ran,
		/** The journal's approval records, oldest first. */
		records: () =>
			session
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType.startsWith("tool_approval_")
						? [{ type: entry.customType, ...(entry.data as Record<string, unknown>) }]
						: [],
				),
		run(args: object, { tool = probe, signal, ...extra }: CallOptions = {}) {
			const callContext = { ...context, ...extra };
			const wrapped = new ExtensionToolWrapper(tool, runner);
			return wrapped.execute(`call-${++calls}`, args as never, signal, undefined, callContext);
		},
		/** Calls an eval prelude, exec-tier `probe` unless `definition` says otherwise, with `parameters`. */
		runPrelude(parameters: unknown, { toolSecrets, ...definition }: PreludeOptions = {}) {
			const source = { documentation: "", javascript: "", python: "", exports: [] };
			const prelude = { name: "probe", ...source, approval: "exec" as const, invoke: execute, ...definition };
			return invokeEvalPrelude(prelude.name, parameters, {
				session: { cwd, settings, getEvalPreludes: () => [prelude] } as unknown as ToolSession,
				toolCallId: `prelude-${++calls}`,
				context: { ...context, toolSecrets },
			});
		},
	};
}
