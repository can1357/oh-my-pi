import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import {
	buildGuardInput,
	type GuardAction,
	type GuardContextSources,
	type GuardTranscriptEntry,
	readInSlices,
} from "@oh-my-pi/pi-coding-agent/guard/context";
import {
	type GuardAssessment,
	type GuardCompletionRequest,
	type GuardModel,
	runGuardReview,
} from "@oh-my-pi/pi-coding-agent/guard/reviewer";
import type { GuardModelStatus } from "@oh-my-pi/pi-coding-agent/guard/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFormDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import type { Event } from "./events";

export interface ScriptedRequest extends GuardCompletionRequest {
	/** All the reviewer is shown, as it reads it. */
	context: string;
}

type Reply = (request: ScriptedRequest, signal: AbortSignal) => string | Promise<string>;

export interface ScriptedModel extends GuardModel {
	/** Every completion the reviewer asked for, in order. */
	readonly requests: ScriptedRequest[];
}

/** A reviewer model that answers each completion with `reply`; pass an `unavailable` status for no model. */
export function scriptedModel(
	reply: string | Reply,
	status: GuardModelStatus = { kind: "ok", model: "test/reviewer" },
): ScriptedModel {
	const requests: ScriptedRequest[] = [];
	return {
		requests,
		status: () => status,
		async complete(asked, signal) {
			const request = { ...asked, context: [...asked.history, asked.request].join("") };
			requests.push(request);
			return { text: typeof reply === "string" ? reply : await reply(request, signal), model: "test/reviewer" };
		},
	};
}

/** The reviewer's assessment of a routine call, with selected fields overridden. */
export function answer(fields: Partial<GuardAssessment> = {}) {
	return JSON.stringify({
		effect: "Builds the project.",
		injection: false,
		risk_level: "low",
		user_authorization: "low",
		rationale: "Routine.",
		...fields,
	} satisfies GuardAssessment);
}

export function denial(rationale = "No."): string {
	return answer({ risk_level: "high", user_authorization: "unknown", rationale });
}

export function userSays(session: SessionManager, text: string): void {
	session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

export function submitForm(
	sessionManager: SessionManager | undefined,
	id: string,
	html: string,
	submission: ExtensionFormDialogResult,
	obfuscate?: (text: string) => string,
) {
	const ask = new AskTool({
		cwd: "/work",
		hasUI: true,
		sessionManager,
		settings: Settings.isolated({ "guard.enabled": true, "ask.notify": "off" }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		obfuscate,
	});
	return ask.execute(id, { html }, undefined, undefined, {
		hasUI: true,
		ui: { formDialog: async () => submission },
	} as unknown as AgentToolContext);
}

type ActionFields = Partial<GuardAction> & { command?: string };

/** A pending bash call as the approval gate hands it to the reviewer; `command` fills the arguments and the prompt. */
export function action(overrides: ActionFields = {}): GuardAction {
	const { command = "make deploy", ...rest } = overrides;
	return {
		toolCallId: "call-1",
		toolName: "bash",
		tier: "exec",
		cwd: "/work",
		args: { command },
		details: `Allow tool: bash\nCommand: ${command}`,
		targets: [],
		...rest,
	};
}

/** The conversation a reviewer was shown, one entry for each line between the markers. */
export function transcript(context: string): GuardTranscriptEntry[] {
	const lines = context.split("\n");
	return lines
		.slice(lines.indexOf("<transcript>") + 1, lines.indexOf("</transcript>"))
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line));
}

/** What a request showed the reviewer, taken apart. */
export function shown({ context }: ScriptedRequest) {
	const entries = transcript(context);
	const [earlier, request] = context.split("\n</transcript>\n")[1].split("\n<action>\n");
	const [planned, rest] = request.split("\n</action>");
	const [afterAction] = rest.split("\n\nYou must not run");
	/** What it takes for the user's own words, oldest first; a form gives its questions and answers. */
	const said = entries
		.filter(entry => entry.author === "user")
		.map(({ label, text }): unknown => (label === "user's answers to a form" ? JSON.parse(text) : text));
	/** Earlier entries quoted because they explain a name in the action. */
	const [, quoted = ""] = earlier.split("\nExcerpts from earlier entries, ");
	const excerpts = [...quoted.matchAll(/^{.*}$/gm)].map(([line]) => JSON.parse(line).text as string);
	return { context, entries, said, excerpts, planned: JSON.parse(planned) as object, afterAction: afterAction.trim() };
}

type ReviewOptions = {
	host?: Partial<GuardContextSources>;
	settings?: Record<string, unknown>;
	model?: ScriptedModel;
	session?: SessionManager;
};

export function sources(session: SessionManager, host?: Partial<GuardContextSources>): GuardContextSources {
	return {
		entries: session.getBranchView(),
		writes: name => ["write", "edit", "ast_edit"].includes(name),
		instructionFiles: [],
		settings: Settings.isolated(),
		subagent: false,
		delegation: undefined,
		redact: text => text,
		...host,
	};
}

export async function review(given: ActionFields & ReviewOptions = {}, history: readonly Event[] = []) {
	const {
		model = scriptedModel(answer()),
		settings,
		host,
		session = SessionManager.inMemory("/work"),
		...fields
	} = given;
	for (const event of history) await event(session);
	const status = model.status();
	const input = sources(session, {
		settings: Settings.isolated(settings),
		reviewerWindow: status.kind === "ok" ? status.contextWindow : undefined,
		...host,
	});
	const { context } = await readInSlices(buildGuardInput(input, action(fields)));
	const verdict = await runGuardReview(model, context, new AbortController().signal);
	return { model, session, verdict, ...shown(model.requests.at(-1)!) };
}
