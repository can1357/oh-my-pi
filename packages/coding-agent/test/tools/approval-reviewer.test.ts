import { describe, expect, it } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ExtensionRunner, ToolApprovalRequestedEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ApprovalBroker, ApprovalOutcome, ApprovalRequestOptions } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { ApprovalReview, ApprovalReviewer } from "@oh-my-pi/pi-coding-agent/tools/approval-review";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import {
	approvalGate,
	type ApprovalGateOptions,
	masking,
	refusal,
	safetyCheck,
	scriptedReviewer,
} from "../helpers/approval-gate";

const allow: ApprovalReview = { decision: "allow", via: "model", reason: "Routine." };
const deny: ApprovalReview = { decision: "deny", via: "model", reason: "Deploys without being asked to." };
const ask: ApprovalReview = { decision: "ask", via: "failure", reason: "The reviewer timed out." };
const args = { command: "make deploy" };

describe("a session reviewer's answer", () => {
	const blocked = /^Blocked by reviewer: Deploys without being asked to\.\n.*workaround.*ask the user/;
	const unapproved = /\nReviewer: The reviewer timed out\.\n.*Stop and ask the user\.$/;

	it.each([
		{ review: allow, person: undefined, runs: true, by: "reviewer", told: /^$/ },
		{ review: deny, person: "once", runs: false, by: "reviewer", told: blocked },
		{ review: ask, person: "once", runs: true, by: "local", told: /^$/ },
		{ review: ask, person: "deny", runs: false, by: "local", told: /denied by user/ },
		{ review: ask, person: undefined, runs: false, by: "local", told: unapproved },
	] as const)("$review.decision, person $person: settled by $by", async ({ review, person, runs, by, told }) => {
		const reviewer = scriptedReviewer(review);
		const { run, ran, dialogs, records, resolved } = await approvalGate({ reviewer, person, extension: () => {} });

		expect(await refusal(run(args))).toMatch(told);
		expect(ran).toEqual(runs ? [args] : []);
		expect(dialogs.map(prompt => prompt.review)).toEqual(review === ask && person ? [ask.reason] : []);
		expect(reviewer.commit).toHaveBeenCalledTimes(1);
		const [{ approvalId }] = reviewer.requests;
		const resolution = { type: "tool_approval_resolved", approvalId, approved: runs, by, review };
		expect(records()).toMatchObject([{ type: "tool_approval_requested", approvalId }, resolution]);
		expect(resolved).toMatchObject([resolution]);
	});

	it("rests on the call as a `tool_call` handler rewrote it, which later handlers and the reviewer cannot edit", async () => {
		const call = { args: { target: { name: "original" } }, cwd: "/work", masked: false };
		const seen: unknown[] = [];
		const see = ({ toolName, source, tier, call }: Partial<ToolApprovalRequestedEvent>) => {
			seen.push(structuredClone({ toolName, source, tier, call }));
			if (isRecord(call?.args) && isRecord(call.args.target)) call.args.target.name = "edited";
		};
		const prepare: ApprovalReviewer["prepare"] = async (request, prompt) => {
			see(request);
			Object.assign(prompt, { full: "edited", session: "edited" });
			return () => ask;
		};
		const { run, ran, dialogs } = await approvalGate({
			reviewer: { mode: "always-ask", prepare },
			person: "once",
			extension: pi => {
				pi.on("tool_call", () => ({ input: structuredClone(call.args) }));
				pi.on("tool_approval_requested", see);
			},
		});

		await run({ target: { name: "submitted" } });

		const review = { toolName: "probe", tier: "exec", call };
		expect(seen).toEqual([{ ...review, source: "mode" }, review]);
		expect(ran).toEqual([call.args]);
		expect(dialogs[0].full).toContain("original");
		expect(dialogs[0].session).not.toBe("edited");
	});

	const messy = "\x1b[31mCheck\x1b[0m two\nlines\r\nbefore\tcontinuing.\x07\u2028End.";

	it.each([allow, deny, ask])(
		"gives the reason of its $decision as one redacted line no edit changes",
		async review => {
			const { token, toolSecrets } = masking("two\nlines");
			const reason = `Check ${token} before continuing. End.`;
			const verdict = { ...review, reason: messy };
			const { run, dialogs, records, resolved } = await approvalGate({
				reviewer: scriptedReviewer(verdict),
				person: "once",
				extension: pi =>
					pi.on("tool_approval_resolved", event => void Object.assign(event.review!, { reason: "edited" })),
			});

			const told = await refusal(run(args, { toolSecrets }));
			verdict.reason = "changed after the decision";

			expect(told).toStartWith(review === deny ? `Blocked by reviewer: ${reason}\n` : "");
			expect(dialogs.map(prompt => prompt.review)).toEqual(review === ask ? [reason] : []);
			expect(resolved).toMatchObject([{ review: { ...review, reason } }]);
			expect(records().at(-1)).toMatchObject({ review: { ...review, reason } });
		},
	);

	it("shows a waiting call's redacted `ask` to extensions, one of which may answer", async () => {
		const { token, toolSecrets } = masking("two\nlines");
		const reason = `Check ${token} before continuing. End.`;
		const { runner, run, records } = await approvalGate({
			reviewer: scriptedReviewer({ ...ask, reason: messy }),
			person: () => {
				expect(records()).toMatchObject([{ type: "tool_approval_requested" }]);
				const [open] = runner.approvalBroker.list();
				expect(open.prompt.review).toBe(reason);
				runner.approvalBroker.resolve(open.approvalId, "once");
				return "deny";
			},
		});

		await run(args, { toolSecrets });
		expect(records().at(-1)).toMatchObject({ approved: true, by: "extension", review: { ...ask, reason } });
	});

	it.each([
		["aborts the call", /Aborted/],
		["fails", /Dialog failed/],
	])("stays on record when the dialog it opened %s", async (what, error) => {
		const turn = new AbortController();
		const { run, records, resolved } = await approvalGate({
			reviewer: scriptedReviewer(ask),
			person: () => {
				if (what === "fails") throw new Error("Dialog failed");
				turn.abort();
				return "once";
			},
			extension: () => {},
		});
		await expect(run(args, { signal: turn.signal })).rejects.toThrow(error);
		expect(resolved).toMatchObject([{ approved: false, by: "local", review: ask }]);
		expect(records().at(-1)).toMatchObject({ approved: false, by: "local", review: ask });
	});
});

describe("calls that never reach a session reviewer", () => {
	const block = { block: true, reason: "blocked by a hook" };
	const byPerson = /denied by user/;
	it.each<[string, RegExp, ApprovalGateOptions, Partial<AgentToolContext>]>([
		["a user `prompt` policy", byPerson, { settings: { "tools.approval": { probe: "prompt" } } }, {}],
		["a tool's own `prompt`", byPerson, { tool: { approval: () => ({ tier: "exec", policy: "prompt" }) } }, {}],
		["a tool's override", byPerson, { tool: { approval: () => ({ tier: "exec", override: true }) } }, {}],
		["a restricted folder", byPerson, { settings: { "tools.restrictedFolders": ["/work"] } }, {}],
		["a provider safety check", byPerson, {}, safetyCheck],
		["a mode the reviewer does not serve", byPerson, { settings: { "tools.approvalMode": "write" } }, {}],
		["a user `deny`", /blocked by user policy/, { settings: { "tools.approval": { probe: "deny" } } }, {}],
		["a hook", /blocked by a hook/, { extension: pi => pi.on("tool_call", () => block) }, {}],
	])("include one stopped by %s", async (_name, refused, options, context) => {
		const reviewer = scriptedReviewer(allow);
		const announced: ToolApprovalRequestedEvent[] = [];
		const attended = await approvalGate({
			reviewer,
			person: "deny",
			extension: pi => pi.on("tool_approval_requested", event => void announced.push(event)),
			...options,
		});
		const unattended = await approvalGate({ reviewer, ...options });
		await expect(attended.run(args, context)).rejects.toThrow(refused);
		await expect(unattended.run(args, context)).rejects.toThrow(/no interactive UI|blocked by/);
		expect([...attended.ran, ...unattended.ran]).toEqual([]);
		expect(reviewer.requests).toHaveLength(0);
		expect(announced.filter(event => "call" in event)).toEqual([]);
		expect(attended.dialogs.filter(prompt => "review" in prompt)).toEqual([]);
	});

	it("include a broker request without its call, of unknown origin or with an override", async () => {
		const { runner } = await approvalGate({ reviewer: scriptedReviewer(allow) });
		const ids = { sessionId: "session", approvalId: "a", toolCallId: "call" };
		const resolved = { policy: "prompt", tier: "exec", override: false, source: "mode" } as const;
		const call = { args, cwd: "/work", masked: false };
		const request = (options: Partial<ApprovalRequestOptions>) =>
			runner.approvalBroker.request(undefined, async () => ({ full: "", compact: "" }), {
				subject: { ...ids, toolName: "probe", approvalMode: "always-ask", safetyChecks: false },
				answerable: false,
				resolved,
				...options,
			});
		const unreviewed: ApprovalOutcome = { answer: "deny", by: "local" };
		expect(await request({})).toEqual(unreviewed);
		expect(await request({ call, resolved: { ...resolved, source: undefined } })).toEqual(unreviewed);
		expect(await request({ call, resolved: { ...resolved, override: true } })).toEqual(unreviewed);
		expect(await request({ call })).toEqual({ answer: "once", by: "reviewer", review: allow });
	});
});

describe("a session review overtaken by something else", () => {
	const answered = { approved: true, by: "extension" };
	const aborted = { approved: false, by: "local", reason: expect.stringContaining("Aborted") };
	type Interrupt = (broker: ApprovalBroker, approvalId: string, turn: AbortController) => void;
	const interruptions: [string, RegExp, { approved: boolean }, Interrupt][] = [
		["an extension answers", /^$/, answered, (broker, approvalId) => broker.resolve(approvalId, "once")],
		["the call aborts", /Aborted/, aborted, (_broker, _approvalId, turn) => turn.abort()],
	];

	it.each(interruptions)("never starts when %s first", async (_name, told, resolved, interrupt) => {
		const turn = new AbortController();
		const reviewer = scriptedReviewer(deny);
		const { runner, run, ran, dialogs, records } = await approvalGate({
			reviewer,
			person: "deny",
			extension: pi =>
				pi.on("tool_approval_requested", event => interrupt(runner.approvalBroker, event.approvalId, turn)),
		});
		expect(await refusal(run(args, { signal: turn.signal }))).toMatch(told);
		expect(ran).toHaveLength(resolved.approved ? 1 : 0);
		expect(reviewer.requests).toHaveLength(0);
		expect(dialogs).toHaveLength(0);
		expect(records()).toMatchObject([{}, resolved]);
		expect(records()[1]).not.toHaveProperty("review");
	});

	it.each(interruptions)(
		"is cancelled, its late result dropped, when %s",
		async (_name, told, resolved, interrupt) => {
			const turn = new AbortController();
			const verdict = Promise.withResolvers<void>();
			const reviewer = scriptedReviewer(deny, { until: verdict.promise });
			const { runner, run, ran, records } = await approvalGate({ reviewer, person: "deny" });
			const call = run(args, { signal: turn.signal });
			const signal = await reviewer.started;

			interrupt(runner.approvalBroker, reviewer.requests[0].approvalId, turn);
			expect(await refusal(call)).toMatch(told);
			expect(signal.aborted).toBe(true);
			verdict.resolve();
			// One loop turn runs everything the late result could still set off.
			await nextTurn();
			expect(ran).toHaveLength(resolved.approved ? 1 : 0);
			expect(reviewer.commit).not.toHaveBeenCalled();
			expect(records()).toMatchObject([{}, resolved]);
			expect(records()[1]).not.toHaveProperty("review");
		},
	);

	it("never starts when the reviewer is removed while the prompt renders", async () => {
		const reviewer = scriptedReviewer(allow);
		const formatApprovalDetails = () => {
			runner.approvalReviewer = undefined;
			return [];
		};
		const { runner, run } = await approvalGate({ reviewer, tool: { formatApprovalDetails } });
		await expect(run(args)).rejects.toThrow(/no interactive UI/);
		expect(reviewer.requests).toHaveLength(0);
	});

	type Gate = { runner: ExtensionRunner; session: SessionManager; file: string; reviewer: ApprovalReviewer };
	it.each<[string, "deny" | undefined, RegExp, number, (gate: Gate) => unknown]>([
		["removed", "deny", /denied by user/, 2, ({ runner }) => void (runner.approvalReviewer = undefined)],
		["left behind by /new", "deny", /Session or working directory changed/, 0, ({ session }) => session.newSession()],
		[
			"left behind before its transcript reopens",
			undefined,
			/no interactive UI/,
			2,
			({ session, file }) => session.newSession().then(() => session.setSessionFile(file)),
		],
		[
			"installed again in a new session",
			undefined,
			/no interactive UI/,
			0,
			({ runner, session, reviewer }) => session.newSession().then(() => void (runner.approvalReviewer = reviewer)),
		],
	])("is dropped when its reviewer is %s", async (_name, person, told, recorded, retire) => {
		using dir = TempDir.createSync("approval-reviewer-");
		const session = SessionManager.create(dir.path(), dir.path());
		const file = (await session.newSession())!;
		const verdict = Promise.withResolvers<void>();
		const reviewer = scriptedReviewer(allow, { until: verdict.promise });
		const { runner, run, ran, dialogs, records } = await approvalGate({ reviewer, session, person });
		const call = run(args);
		await reviewer.started;

		await retire({ runner, session, file, reviewer });
		verdict.resolve();
		await expect(call).rejects.toThrow(told);
		// The journal open now holds both records or, when it belongs to a later session, neither.
		expect(records()).toHaveLength(recorded);
		expect(reviewer.commit).not.toHaveBeenCalled();
		expect(dialogs.filter(prompt => "review" in prompt)).toEqual([]);

		runner.approvalReviewer = reviewer;
		await run(args);
		// An allow covers its own call only.
		runner.approvalReviewer = undefined;
		await expect(run(args)).rejects.toThrow();
		expect(ran).toEqual([args]);
		await session.close();
	});
});
