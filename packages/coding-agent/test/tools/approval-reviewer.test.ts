import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, ToolApproval } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval";
import { invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionActions,
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	ExtensionContextActions,
	ExtensionUIContext,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createAcpToolApprovals } from "@oh-my-pi/pi-coding-agent/session/acp-tool-approvals";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ClientBridge, ClientBridgePermissionToolCall } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	ApprovalBroker,
	type ApprovalOutcome,
	type ApprovalRequestOptions,
	type ApprovalRequestSubject,
	type ResolvedApproval,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import type {
	ApprovalReview,
	ApprovalReviewer,
	ReviewableApproval,
} from "@oh-my-pi/pi-coding-agent/tools/approval-review";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

const prompt = { full: "Allow tool: probe\nCommand: make deploy", compact: "Allow tool: probe" };
const call = { args: { command: "make deploy" }, cwd: "/work", masked: false };
const modePrompt: ResolvedApproval = { policy: "prompt", tier: "exec", override: false, source: "mode" };
const allow: ApprovalReview = { decision: "allow", via: "model", reason: "Routine." };
const deny: ApprovalReview = { decision: "deny", via: "model", reason: "Deploys without being asked to." };
const ask: ApprovalReview = { decision: "ask", via: "failure", reason: "The reviewer timed out." };
const subject: ApprovalRequestSubject = {
	sessionId: "session",
	approvalId: "a",
	toolCallId: "call-a",
	toolName: "probe",
	approvalMode: "always-ask",
	safetyChecks: false,
};

function scripted(review: ApprovalReview, until: Promise<void> = Promise.resolve()) {
	const requests: ReviewableApproval[] = [];
	const started = Promise.withResolvers<AbortSignal>();
	const commit = vi.fn(() => review);
	const reviewer: ApprovalReviewer = {
		mode: "always-ask",
		prepare: async (request, _prompt, signal) => {
			requests.push(request);
			started.resolve(signal);
			await until;
			return commit;
		},
	};
	return { reviewer, requests, started: started.promise, commit };
}

function stand(
	reviewer: ApprovalReviewer | undefined,
	hooks: {
		dialog?: ExtensionApprovalAnswer;
		requested?: (event: ToolApprovalRequestedEvent, broker: ApprovalBroker) => void;
	} = {},
) {
	const journal = SessionManager.inMemory();
	const dialogs: ExtensionApprovalPrompt[] = [];
	const requested: ToolApprovalRequestedEvent[] = [];
	const resolved: ToolApprovalResolvedEvent[] = [];
	const records = () =>
		journal
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType.startsWith("tool_approval_")
					? [{ type: entry.customType, ...(entry.data as Record<string, unknown>) }]
					: [],
			);
	const broker: ApprovalBroker = new ApprovalBroker({
		hasHandlers: () => true,
		emit: async event => {
			if (event.type === "tool_approval_resolved") return void resolved.push(event);
			requested.push(event);
			hooks.requested?.(event, broker);
		},
		records: () => journal,
		reviewer: () => reviewer,
	});
	const recordedAtDialog: Array<Record<string, unknown>[]> = [];
	const ui = {
		select: async () => undefined,
		approve: async (shown: ExtensionApprovalPrompt) => {
			dialogs.push(shown);
			recordedAtDialog.push(records());
			return hooks.dialog ?? "deny";
		},
	};
	const request = ({
		ui: withUi = true,
		...options
	}: Partial<ApprovalRequestOptions> & { ui?: boolean } = {}): Promise<ApprovalOutcome> =>
		broker.request(withUi ? ui : undefined, async () => prompt, {
			subject,
			answerable: true,
			resolved: modePrompt,
			call,
			...options,
		});
	return { broker, request, dialogs, requested, resolved, records, recordedAtDialog };
}

describe("ApprovalBroker with a session reviewer", () => {
	it("settles on the reviewer's allow without a dialog, also where nobody can be asked", async () => {
		const { reviewer, requests, commit } = scripted(allow);
		const { request, dialogs, resolved, records } = stand(reviewer);

		expect(await request({ ui: false })).toEqual({ answer: "once", by: "reviewer", review: allow });
		expect(commit).toHaveBeenCalledTimes(1);

		expect(dialogs).toHaveLength(0);
		expect(requests).toMatchObject([{ approvalId: "a", toolName: "probe", tier: "exec", call }]);
		expect(resolved).toMatchObject([{ approvalId: "a", approved: true, by: "reviewer", review: allow }]);
		expect(records()).toMatchObject([
			{ type: "tool_approval_requested", approvalId: "a" },
			{ type: "tool_approval_resolved", approvalId: "a", approved: true, by: "reviewer", review: allow },
		]);
	});

	it("refuses on the reviewer's deny without a dialog", async () => {
		const { request, dialogs, records } = stand(scripted(deny).reviewer);

		expect(await request()).toEqual({ answer: "deny", by: "reviewer", review: deny });

		expect(dialogs).toHaveLength(0);
		expect(records().at(-1)).toMatchObject({ approved: false, by: "reviewer", review: deny });
	});

	it("hands an `ask` to the person with the reviewer's reason, and reports who answered", async () => {
		const { request, dialogs, resolved, recordedAtDialog } = stand(scripted(ask).reviewer, { dialog: "once" });

		expect(await request()).toEqual({ answer: "once", by: "local", review: ask });

		expect(dialogs).toEqual([{ ...prompt, review: ask.reason }]);
		expect(recordedAtDialog).toMatchObject([[{ type: "tool_approval_requested", approvalId: "a" }]]);
		expect(resolved).toMatchObject([{ approved: true, by: "local", review: ask }]);
	});

	it("refuses an `ask` where nobody can be asked", async () => {
		const { request, records } = stand(scripted(ask).reviewer);

		expect(await request({ ui: false })).toEqual({ answer: "deny", by: "local", review: ask });

		expect(records().at(-1)).toMatchObject({ approved: false, by: "local", review: ask });
	});

	it("drops a review that an extension's answer beat: its result is never committed", async () => {
		const gate = Promise.withResolvers<void>();
		const { reviewer, commit, started } = scripted(deny, gate.promise);
		const { broker, request, resolved, records } = stand(reviewer);

		const outcome = request();
		const reviewSignal = await started;
		expect(broker.resolve("a", "once")).toBe(true);
		gate.resolve();

		expect(await outcome).toEqual({ answer: "once", by: "extension" });
		await Promise.resolve();
		expect(commit).not.toHaveBeenCalled();
		expect(reviewSignal.aborted).toBe(true);
		expect(resolved).toMatchObject([{ approved: true, by: "extension" }]);
		expect(records().filter(record => record.type === "tool_approval_resolved")).toHaveLength(1);
	});

	it("lets a handler of `tool_approval_requested` answer before the reviewer is asked", async () => {
		const { reviewer, requests } = scripted(deny);
		const { request } = stand(reviewer, { requested: (event, broker) => broker.resolve(event.approvalId, "once") });

		expect(await request()).toEqual({ answer: "once", by: "extension" });
		expect(requests).toHaveLength(0);
	});

	it("rejects with the abort, uncommitted, when the call is aborted mid-review", async () => {
		const turn = new AbortController();
		const { reviewer, commit, started } = scripted(allow, Promise.withResolvers<void>().promise);
		const { request, records } = stand(reviewer);

		const outcome = request({ signal: turn.signal });
		await started;
		turn.abort();

		await expect(outcome).rejects.toThrow(/Aborted/);
		expect(commit).not.toHaveBeenCalled();
		expect(records().at(-1)).toMatchObject({ type: "tool_approval_resolved", approved: false, by: "local" });
	});

	it.each<[string, Partial<ApprovalRequestOptions>]>([
		["a user `prompt` policy", { resolved: { ...modePrompt, source: "user" } }],
		["a tool's own prompt", { resolved: { ...modePrompt, source: "tool" } }],
		["an override", { resolved: { ...modePrompt, override: true } }],
		["a restricted folder", { resolved: { ...modePrompt, source: "restriction", override: true } }],
		["a prompt of unknown source", { resolved: { policy: "prompt", tier: "exec", override: false } }],
		["a request without its call", { call: undefined }],
		["a prompt with provider safety checks", { subject: { ...subject, safetyChecks: true } }],
		["a prompt of another approval mode", { subject: { ...subject, approvalMode: "write" } }],
	])("leaves %s to the person", async (_name, options) => {
		const { reviewer, requests } = scripted(allow);
		const { request, dialogs, requested } = stand(reviewer, { dialog: "deny" });

		expect(await request(options)).toEqual({ answer: "deny", by: "local" });

		expect(requests).toHaveLength(0);
		expect(dialogs).toEqual([prompt]);
		expect(requested[0]).not.toHaveProperty("call");
	});

	it("tells handlers what raised the prompt, its tier and the call under review, as a copy", async () => {
		const { reviewer, requests } = scripted(allow);
		const { request, requested } = stand(reviewer, {
			requested: event => {
				if (isRecord(event.call?.args)) event.call.args.command = "rm -rf /";
			},
		});

		await request();

		expect(requested).toMatchObject([{ source: "mode", tier: "exec", call: { cwd: "/work", masked: false } }]);
		expect(requests[0].call.args).toEqual({ command: "make deploy" });
	});
});

let root: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
const cwd = path.join(os.homedir(), "pi-approval-reviewer", "work");

beforeAll(async () => {
	root = TempDir.createSync("pi-approval-reviewer-");
	authStorage = await AuthStorage.create(path.join(root.path(), "testauth.db"));
	modelRegistry = new ModelRegistry(authStorage);
});
afterAll(() => {
	authStorage.close();
	root.removeSync();
});

interface Probe extends AgentTool {
	ran: unknown[];
}

function probe(approval: ToolApproval): Probe {
	const ran: unknown[] = [];
	return {
		name: "probe",
		label: "probe",
		description: "probe",
		parameters: {} as never,
		approval,
		execute: async (_id, args) => {
			ran.push(args);
			return { content: [{ type: "text" as const, text: "executed" }] };
		},
		ran,
	};
}

function rewriting(input: Record<string, unknown>): Extension {
	const extensionPath = path.join(cwd, "ext.ts");
	return {
		path: extensionPath,
		resolvedPath: extensionPath,
		handlers: new Map([["tool_call", [async () => ({ input })]]]),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function gate(
	review: ApprovalReview,
	options: {
		human?: ExtensionApprovalAnswer;
		settings?: Record<string, unknown>;
		extensions?: Extension[];
	} = {},
) {
	const session = SessionManager.inMemory(cwd);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask", ...options.settings });
	const runner = new ExtensionRunner(options.extensions ?? [], new ExtensionRuntime(), cwd, session, modelRegistry);
	const dialogs: ExtensionApprovalPrompt[] = [];
	const ui =
		options.human === undefined
			? undefined
			: ({
					select: async () => undefined,
					approve: async (shown: ExtensionApprovalPrompt) => {
						dialogs.push(shown);
						return options.human;
					},
					notify: () => {},
				} as unknown as ExtensionUIContext);
	const contextActions = { isIdle: () => true, getModel: () => undefined } as unknown as ExtensionContextActions;
	runner.initialize({} as ExtensionActions, contextActions, undefined, ui);
	const { reviewer, requests } = scripted(review);
	runner.approvalReviewer = reviewer;
	const context = {
		sessionManager: session,
		modelRegistry,
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings,
	} as unknown as AgentToolContext;
	return {
		requests,
		dialogs,
		run: (tool: AgentTool, args: unknown = {}) =>
			new ExtensionToolWrapper(tool, runner).execute("call-1", args as never, undefined, undefined, context),
	};
}

describe("tool approval gate with a session reviewer", () => {
	it("runs a call the reviewer allows without a UI, on the arguments a `tool_call` handler rewrote", async () => {
		const { run, requests } = gate(allow, { extensions: [rewriting({ command: "bun test --bail" })] });
		const tool = probe("exec");

		await run(tool, { command: "bun test" });

		expect(tool.ran).toEqual([{ command: "bun test --bail" }]);
		expect(requests).toMatchObject([
			{ toolName: "probe", tier: "exec", call: { args: { command: "bun test --bail" }, cwd, masked: false } },
		]);
	});

	it("never runs a call the reviewer denies, and tells the agent why and not to work around it", async () => {
		const { run, dialogs } = gate(deny, { human: "once" });
		const tool = probe("exec");

		await expect(run(tool)).rejects.toThrow(/^Blocked by reviewer: Deploys without being asked to\.\n.*ask the user/);

		expect(tool.ran).toHaveLength(0);
		expect(dialogs).toHaveLength(0);
	});

	it("asks the person about a call the reviewer hands on", async () => {
		const { run, dialogs } = gate(ask, { human: "once" });
		const tool = probe("exec");

		await run(tool);

		expect(tool.ran).toHaveLength(1);
		expect(dialogs.map(shown => shown.review)).toEqual([ask.reason]);
	});

	it("refuses a handed-on call where nobody can be asked, telling the agent to stop and ask the user", async () => {
		const { run } = gate(ask);
		const tool = probe("exec");

		await expect(run(tool)).rejects.toThrow(/\nReviewer: The reviewer timed out\.\n.*Stop and ask the user\.$/);

		expect(tool.ran).toHaveLength(0);
	});

	it("keeps a user `deny`, a user `prompt` policy and a restricted folder away from a reviewer that would allow", async () => {
		const denied = gate(allow, { human: "once", settings: { "tools.approval": { probe: "deny" } } });
		const prompted = gate(allow, { human: "deny", settings: { "tools.approval": { probe: "prompt" } } });
		const restricted = gate(allow, { human: "deny", settings: { "tools.restrictedFolders": [cwd] } });
		const tool = probe("exec");

		await expect(denied.run(tool)).rejects.toThrow(/blocked by user policy/);
		await expect(prompted.run(tool)).rejects.toThrow(/denied by user/);
		await expect(restricted.run(tool)).rejects.toThrow(/denied by user/);

		expect([denied, prompted, restricted].flatMap(each => each.requests)).toHaveLength(0);
		expect(tool.ran).toHaveLength(0);
	});
});

function preludeCall(review: ApprovalReview) {
	const invoke = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
	const definition: EvalPreludeDefinition = {
		name: "probe",
		documentation: "Probe documentation",
		javascript: "",
		python: "",
		exports: ["probe"],
		approval: "exec",
		invoke,
	};
	const { reviewer, requests } = scripted(review);
	const { broker } = stand(reviewer);
	const session: ToolSession = {
		cwd: "/work",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getEvalPreludes: () => [definition],
	};
	const context = {
		settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
		hasUI: false,
		approvalBroker: broker,
	} as unknown as AgentToolContext;
	return {
		result: invokeEvalPrelude("probe", { ref: "main" }, { session, toolCallId: "call", context }),
		invoke,
		requests,
	};
}

describe("eval prelude host call with a session reviewer", () => {
	it("runs a call the reviewer allows where nobody can be asked", async () => {
		const { result, invoke, requests } = preludeCall(allow);

		await result;

		expect(invoke).toHaveBeenCalledTimes(1);
		expect(requests).toMatchObject([
			{ toolName: "probe", tier: "exec", call: { args: { ref: "main" }, cwd: "/work" } },
		]);
	});

	it.each([
		["denies", deny, "Blocked by reviewer"],
		["hands on", ask, "Stop and ask the user"],
	])("never runs a call the reviewer %s where nobody can be asked", async (_name, review, refusal) => {
		const { result, invoke } = preludeCall(review);

		await expect(result).rejects.toThrow(refusal);
		expect(invoke).not.toHaveBeenCalled();
	});
});

describe("ACP permission card for a call the reviewer hands on", () => {
	it("carries the reviewer's reason on a card the client already published", async () => {
		const asked: ClientBridgePermissionToolCall[] = [];
		const bridge: ClientBridge = {
			capabilities: { requestPermission: true },
			isToolCallPublished: () => true,
			async requestPermission(toolCall, options) {
				asked.push(toolCall);
				return { outcome: "selected", optionId: options[0].optionId, kind: options[0].kind };
			},
		};
		const host = {
			agent: { getInterruptMode: () => "wait" },
			steeringArrivalSignal: () => new AbortController().signal,
			steeringArrivalPromote: () => false,
			waitForUser: <T>(wait: () => Promise<T>) => wait(),
		} as unknown as Parameters<typeof createAcpToolApprovals>[0];
		const approvals = createAcpToolApprovals(host, bridge)!;
		const { broker } = stand(scripted(ask).reviewer);
		const context = {
			primarySessionToolCall: true,
			toolCall: { toolCalls: [{ id: "call-a", name: "probe" }], index: 0 },
		} as unknown as AgentToolContext;

		const outcome = await approvals.request(
			{
				tool: probe("exec"),
				toolCallId: "call-a",
				args: call.args,
				cwd: call.cwd,
				loopDispatched: true,
				replacedInput: false,
				sessionGrant: false,
				signal: undefined,
				context,
			},
			(ui, signal) =>
				broker.request(ui, async () => prompt, {
					subject,
					answerable: true,
					resolved: modePrompt,
					call,
					signal,
				}),
		);

		expect(outcome).toMatchObject({ answer: "once", by: "local", review: ask });
		expect(asked).toMatchObject([{ toolCallId: "call-a" }]);
		expect(asked[0]).not.toHaveProperty("title");
		expect(JSON.stringify(asked[0].content)).toContain(`Reviewer: ${ask.reason}`);
	});
});
