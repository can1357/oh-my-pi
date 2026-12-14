import { describe, expect, it, vi } from "bun:test";
import type {
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	ToolApprovalRequestedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ApprovalAnswerer,
	ApprovalBroker,
	type ApprovalRequestSubject,
} from "@oh-my-pi/pi-coding-agent/tools/approval";

const prompt = { full: "Allow tool: probe", compact: "Allow tool: probe", session: "Approve probe for this session" };
const buildPrompt = async () => prompt;
const subject = (approvalId: string): ApprovalRequestSubject => ({
	sessionId: "session",
	approvalId,
	toolCallId: `call-${approvalId}`,
	toolName: "probe",
	approvalMode: "always-ask",
	safetyChecks: false,
});
/** A broker reporting to no handlers and a throwaway journal. */
const newBroker = () => {
	const journal = SessionManager.inMemory();
	return new ApprovalBroker({ hasHandlers: () => false, emit: async () => {}, records: () => journal });
};

/** A dialog the test answers, recording the signal it was opened with. */
function dialog() {
	const opened = Promise.withResolvers<AbortSignal | undefined>();
	const answer = Promise.withResolvers<ExtensionApprovalAnswer>();
	const ui = {
		select: vi.fn(async () => undefined),
		approve: vi.fn(async (_prompt: unknown, options?: { signal?: AbortSignal }) => {
			opened.resolve(options?.signal);
			return answer.promise;
		}),
		notify: vi.fn(),
	};
	return { ui, opened: opened.promise, answer };
}

const never = <T>() => Promise.withResolvers<T>().promise;

interface Hooks {
	build?: () => Promise<ExtensionApprovalPrompt>;
	approve?: () => Promise<ExtensionApprovalAnswer>;
	requested?: (event: ToolApprovalRequestedEvent) => Promise<void>;
	resolved?: () => Promise<void>;
	/** Runs after the request settled, for what a hook observed mid-flight. */
	check?: () => void;
}

interface Turn {
	abort(): void;
	resolve(approvalId: string, answer: unknown): boolean;
}

/** A request with handlers for both events, a dialog and a journal, where `arrange` decides what happens at each step. */
function journaledRequest(arrange: (turn: Turn) => Hooks) {
	const controller = new AbortController();
	const journal = SessionManager.inMemory();
	const events: string[] = [];
	let hooks: Hooks = {};
	const broker = new ApprovalBroker({
		hasHandlers: () => true,
		emit: async event => {
			events.push(event.type);
			if (event.type === "tool_approval_requested") await hooks.requested?.(event);
			else await hooks.resolved?.();
		},
		records: () => journal,
	});
	hooks = arrange({ abort: () => controller.abort(), resolve: (id, answer) => broker.resolve(id, answer) });
	const ui = { select: async () => undefined, approve: hooks.approve ?? never, notify: () => {} };
	const outcome = broker.request(ui, hooks.build ?? buildPrompt, {
		subject: subject("x"),
		answerable: true,
		signal: controller.signal,
	});
	const records = () =>
		journal
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType.startsWith("tool_approval_")
					? [{ type: entry.customType, ...(entry.data as Record<string, unknown>) }]
					: [],
			);
	return { outcome, records, events, check: hooks.check };
}

describe("ApprovalBroker journals every request with exactly one resolution", () => {
	const cases: Array<{
		name: string;
		arrange: (turn: Turn) => Hooks;
		approved: boolean;
		by: ApprovalAnswerer;
		rejects: RegExp;
	}> = [
		{
			name: "aborted while the prompt renders",
			arrange: turn => ({ build: () => (turn.abort(), never()) }),
			approved: false,
			by: "local",
			rejects: /Aborted/,
		},
		// Between the render resolving and the request announcing itself lies a window a few microtasks wide.
		// Sweeping the abort across it keeps one row inside the window however `untilAborted` schedules its hops.
		...[0, 1, 2, 3].map(hops => ({
			name: `aborted ${hops} microtask(s) after the prompt rendered`,
			arrange: (turn: Turn): Hooks => ({
				build: () => {
					const rendered = Promise.resolve(prompt);
					let delay: Promise<unknown> = rendered;
					for (let hop = 0; hop < hops; hop++) delay = delay.then(() => {});
					void delay.then(() => turn.abort());
					return rendered;
				},
			}),
			approved: false,
			by: "local" as const,
			rejects: /Aborted/,
		})),
		{
			name: "the prompt fails to render",
			arrange: () => ({
				build: async () => {
					throw new Error("formatter broke");
				},
			}),
			approved: false,
			by: "local",
			rejects: /formatter broke/,
		},
		{
			name: "aborted inside a tool_approval_requested handler",
			arrange: turn => ({ requested: async () => turn.abort() }),
			approved: false,
			by: "local",
			rejects: /Aborted/,
		},
		{
			name: "aborted while the dialog is open",
			arrange: turn => ({ approve: () => (turn.abort(), never()) }),
			approved: false,
			by: "local",
			rejects: /Aborted/,
		},
		{
			name: "the dialog throws",
			arrange: () => ({
				approve: async () => {
					throw new Error("ui gone");
				},
			}),
			approved: false,
			by: "local",
			rejects: /ui gone/,
		},
		{
			name: "an extension approves, then the call aborts while tool_approval_resolved handlers run",
			arrange: turn => ({
				requested: async event => {
					turn.resolve(event.approvalId, "once");
				},
				resolved: async () => turn.abort(),
			}),
			approved: true,
			by: "extension",
			rejects: /Aborted/,
		},
		{
			name: "aborted first, then a late extension answer is refused",
			arrange: turn => {
				let late: boolean | undefined;
				return {
					approve: () => {
						turn.abort();
						late = turn.resolve("x", "once");
						return never();
					},
					check: () => expect(late).toBe(false),
				};
			},
			approved: false,
			by: "local",
			rejects: /Aborted/,
		},
	];

	it.each(cases)("$name", async ({ arrange, approved, by, rejects }) => {
		const { outcome, records, events, check } = journaledRequest(arrange);
		await expect(outcome).rejects.toThrow(rejects);
		check?.();
		const journal = records();
		expect(journal.map(record => record.type)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
		expect(journal[1]).toMatchObject({ approved, by });
		expect(events.filter(type => type === "tool_approval_resolved")).toHaveLength(
			events.filter(type => type === "tool_approval_requested").length,
		);
	});
});

describe("ApprovalBroker", () => {
	it("settles once on the dialog's answer: a later extension answer is refused, not accepted and dropped", async () => {
		const broker = newBroker();
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("a"), answerable: true });
		await opened;
		answer.resolve("deny");
		expect(await outcome).toEqual({ answer: "deny", by: "local" });
		expect(broker.resolve("a", "once")).toBe(false);
		expect(broker.list()).toEqual([]);
		expect(ui.notify).not.toHaveBeenCalled();
	});

	it("an extension answer racing the dialog's is applied exactly when it was accepted", async () => {
		const broker = newBroker();
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("b"), answerable: true });
		const dialogSignal = await opened;
		answer.resolve("deny");
		const accepted = broker.resolve("b", "session");
		expect(accepted).toBe(true);
		expect(await outcome).toEqual({ answer: "session", by: "extension" });
		expect(dialogSignal?.aborted).toBe(true);
		expect(ui.notify).toHaveBeenCalledWith("Approval for probe answered by extension", "info");
	});

	it("aborting rejects the request, closes the dialog and turns a late answer away", async () => {
		const broker = newBroker();
		const { ui, opened } = dialog();
		const turn = new AbortController();
		const outcome = broker.request(ui, buildPrompt, {
			subject: subject("c"),
			answerable: true,
			signal: turn.signal,
		});
		const dialogSignal = await opened;
		expect(broker.list().map(open => open.approvalId)).toEqual(["c"]);
		turn.abort();
		await expect(outcome).rejects.toThrow(/Aborted/);
		expect(dialogSignal?.aborted).toBe(true);
		expect(broker.resolve("c", "once")).toBe(false);
		expect(broker.list()).toEqual([]);
	});
});

describe("ApprovalBroker approval timeout", () => {
	it("an unanswered approval expires to a typed denial, closes the dialog and refuses late answers", async () => {
		const journal = SessionManager.inMemory();
		const resolved: unknown[] = [];
		const broker = new ApprovalBroker({
			hasHandlers: () => true,
			emit: async event => {
				if (event.type === "tool_approval_resolved") resolved.push(event);
			},
			records: () => journal,
		});
		const { ui, opened } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true, timeoutMs: 20 });
		const dialogSignal = await opened;
		expect(await outcome).toEqual({ answer: "deny", by: "local", expired: true });
		expect(dialogSignal?.aborted).toBe(true);
		expect(broker.resolve("t", "once")).toBe(false);
		expect(broker.list()).toEqual([]);
		expect(resolved).toEqual([
			expect.objectContaining({
				approvalId: "t",
				approved: false,
				by: "local",
				expired: true,
				reason: "no answer within 20ms",
			}),
		]);
		const record = journal
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === "tool_approval_resolved");
		expect(record).toMatchObject({ data: { approved: false, by: "local", expired: true } });
	});

	it("an answer before the deadline wins and the deadline never fires after it", async () => {
		const broker = newBroker();
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("u"), answerable: true, timeoutMs: 30 });
		await opened;
		answer.resolve("once");
		expect(await outcome).toEqual({ answer: "once", by: "local" });
		await Bun.sleep(60);
		expect(broker.resolve("u", "deny")).toBe(false);
	});

	it("an extension answer before the deadline wins", async () => {
		const broker = newBroker();
		const { ui, opened } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("v"), answerable: true, timeoutMs: 30 });
		await opened;
		expect(broker.resolve("v", "session")).toBe(true);
		expect(await outcome).toEqual({ answer: "session", by: "extension" });
	});

	it("a deadline that runs out while tool_approval_requested handlers run still denies", async () => {
		const journal = SessionManager.inMemory();
		const broker = new ApprovalBroker({
			hasHandlers: () => true,
			emit: async event => {
				if (event.type === "tool_approval_requested") await Bun.sleep(60);
			},
			records: () => journal,
		});
		const { ui } = dialog();
		const outcome = await broker.request(ui, buildPrompt, { subject: subject("w"), answerable: true, timeoutMs: 20 });
		expect(outcome).toEqual({ answer: "deny", by: "local", expired: true });
		expect(ui.approve).not.toHaveBeenCalled();
	});

	it("without a timeout an unanswered approval keeps waiting", async () => {
		const broker = newBroker();
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("y"), answerable: true });
		await opened;
		await Bun.sleep(40);
		expect(broker.list().map(open => open.approvalId)).toEqual(["y"]);
		answer.resolve("deny");
		expect(await outcome).toEqual({ answer: "deny", by: "local" });
	});
});
