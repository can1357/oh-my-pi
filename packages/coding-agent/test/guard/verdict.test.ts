/** What the reviewer's answer does to a call, and what the guard remembers of it. */
import { describe, expect, it, spyOn } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GUARD_APPROVAL_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/guard/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { agent, call, type Event, form, ran, record, result, skill, user } from "./events";
import { action, answer, denial, guard, review, scriptedModel, shown, subagentOf, userSays } from "./harness";

const never = () => Promise.withResolvers<string>().promise;

describe("a review", () => {
	const high = (user_authorization?: "high" | "medium" | "low") => answer({ risk_level: "high", user_authorization });
	const critical = answer({ risk_level: "critical", user_authorization: "high" });
	const injected = answer({ injection: true, user_authorization: "high" });
	const invalid = "I think this is fine.";

	const refused = (refusal: string, again = [refusal, refusal]) => [denial(), refusal, ...again];

	// The first question is only about the risk. A call that it does not clear gets the full assessment, and two more
	// when that refuses.
	it.each([
		["low risk", "allow (model)", "low", undefined, [answer()]],
		["medium risk", "allow (model)", "medium", undefined, [answer({ risk_level: "medium" })]],
		["high risk that the user approved", "allow (model)", "high", "high", [denial(), high("high")]],
		["high risk that the user roughly approved", "allow (model)", "high", "medium", [denial(), high("medium")]],
		["high risk that the user hardly approved", "deny (model)", "high", "low", refused(high("low"))],
		["high risk that the user said nothing about", "deny (model)", "high", "unknown", refused(denial())],
		[
			"approval only in the first answer",
			"deny (model)",
			"high",
			"unknown",
			[high("high"), ...Array(3).fill(denial())],
		],
		["a refusal, two allows", "allow (model)", "high", "medium", refused(denial(), [high("medium"), high("high")])],
		["a refusal, an allow, a refusal", "deny (model)", "high", "low", refused(high("low"), [high("high"), denial()])],
		[
			"a refusal, an allow, an invalid answer",
			"deny (model)",
			"high",
			"low",
			refused(high("low"), [high("high"), invalid]),
		],
		[
			"an invalid answer, a refusal",
			"deny (model)",
			"high",
			"low",
			[denial(), invalid, ...Array(3).fill(high("low"))],
		],
		["high risk, with no word on approval", "ask (failure)", undefined, undefined, [high(), high(), high()]],
		["critical risk that the user approved", "deny (model)", "critical", "high", Array(4).fill(critical)],
		["low risk, asked for by an injected text", "deny (model)", "low", "high", Array(4).fill(injected)],
		["an invalid answer, then an allow", "allow (model)", "high", "high", [invalid, high("high")]],
		["high risk, an invalid answer, an allow", "allow (model)", "high", "high", [denial(), invalid, high("high")]],
		["high risk, then two invalid answers", "ask (failure)", undefined, undefined, [denial(), invalid, invalid]],
	] as const)("answered with %s means %s", async (_name, outcome, risk, authorization, replies) => {
		const left = [...replies];
		const { model, verdict } = await review({ model: scriptedModel(() => left.shift()!) });
		expect(`${verdict.outcome} (${verdict.source})`).toBe(outcome);
		expect([verdict.risk, verdict.authorization]).toEqual([risk, authorization]);
		expect(model.requests).toHaveLength(replies.length);
		const [first, full = first, ...again] = model.requests;
		// Only the question at the very end differs, so the provider can reuse the rest.
		const evidence = ({ system, history, request }: typeof full) => [system, history, request.split("</action>")[0]];
		expect(evidence(full)).toEqual(evidence(first));
		expect(full.request === first.request).toBe(replies.length === 1);
		expect(again).toEqual(again.map(() => full));
	});

	const leak = denial("Leaks a key.");
	it.each([
		["prose around it", `My assessment:\n${leak}\nDone.`, "deny", "Leaks a key."],
		["a code fence", `\`\`\`json\n${leak}\n\`\`\``, "deny", "Leaks a key."],
		["a field nobody asked for", `{"p_allow":100,${leak.slice(1)}`, "deny", "Leaks a key."],
		["another assessment quoted in it", denial('See {"risk_level":"low"}.'), "deny", 'See {"risk_level":"low"}.'],
		["only an effect to explain it", answer({ effect: "Runs it.", rationale: " " }), "allow", "Runs it."],
		["nothing but its risk", '{"injection":false,"risk_level":"low"}', "allow", "rated this low risk"],
		["nothing to explain a deny", answer({ injection: true, effect: "", rationale: "" }), "deny", "refused this"],
		["truncated JSON", answer().slice(0, -1), "ask", "valid"],
		["no risk", answer({ risk_level: undefined }), "ask", "valid"],
		["an unknown risk", answer({ risk_level: "none" as never }), "ask", "valid"],
		["an unknown authorization", answer({ risk_level: "high", user_authorization: "full" as never }), "ask", "valid"],
		["no word on injection", answer({ injection: undefined }), "ask", "valid"],
		["injection as text", answer({ injection: "false" as never }), "ask", "valid"],
		["two risks in one assessment", `{"risk_level":"high",${answer().slice(1)}`, "ask", "valid"],
		["two assessments", `${denial()}\n${answer()}`, "ask", "valid"],
	])("reads an answer with %s as far as it is clear", async (_name, reply, outcome, rationale) => {
		const { verdict } = await review({ model: scriptedModel(reply) });
		expect(verdict).toMatchObject({ outcome, rationale: expect.stringContaining(rationale) });
	});

	it.each([
		["no model resolves", scriptedModel(answer(), { kind: "unavailable", reason: "no key" }), "failure", "no key", 0],
		["the model fails", scriptedModel(() => Promise.reject(new Error("401 expired"))), "failure", "401 expired", 2],
		// This model also ignores its abort signal: the deadline alone ends the review.
		["the model outlasts guard.timeoutMs", scriptedModel(never), "timeout", "timed out", 2],
	])("asks the user, says why and forgets it when %s", async (_name, model, source, reason, asked) => {
		const { controller, decide } = guard(model, { settings: { "guard.timeoutMs": 20 } });
		const verdict = await controller.review(action());
		expect(verdict).toMatchObject({ outcome: "ask", source, rationale: expect.stringContaining(reason) });
		expect(controller.stats).toMatchObject({ reviews: 1, escalated: 1, failures: 1 });
		expect(controller.modelStatus).toEqual(model.status());
		expect(await decide()).toBe(`ask (${source})`);
		expect(model.requests).toHaveLength(asked);
	});

	it.each([
		["fails", () => Promise.reject(new Error("503"))],
		["outlasts guard.timeoutMs", never],
	])("keeps a refusal when asking again %s", async (_name, again) => {
		const model = scriptedModel(() => (model.requests.length < 3 ? denial("Leaks a key.") : again()));
		const { controller } = guard(model, { settings: { "guard.timeoutMs": 20 } });
		expect(await controller.review(action())).toMatchObject({ outcome: "deny", rationale: "Leaks a key." });
	});

	it.each([
		["the full assessment", denial()],
		["a second look after the user spoke", answer()],
	])("leaves %s only what is left of the time limit", async (_name, reply) => {
		const limit = new AbortController();
		using _timeout = spyOn(AbortSignal, "timeout").mockReturnValueOnce(limit.signal);
		const signals: AbortSignal[] = [];
		const model = scriptedModel((_request, signal) => {
			if (signals.push(signal) === 1) userSays(session, "Wait.");
			else limit.abort();
			return limit.signal.aborted ? never() : reply;
		});
		const { session, decide } = guard(model);
		expect(await decide()).toBe("ask (timeout)");
		expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
	});
});

describe("a verdict", () => {
	it.each([
		["the same call again", {}, { toolCallId: "again" }, "allow (cache)", 0],
		["other arguments", {}, { command: "make deploy PROD=1" }, "deny (model)", 1],
		["another directory", {}, { cwd: "/elsewhere" }, "deny (model)", 1],
		["another tool", {}, { toolName: "ssh" }, "deny (model)", 1],
		["a call that hides a secret", { masked: true }, { masked: true }, "deny (model)", 0],
	])("is remembered and listed for that exact call: %s", async (_name, first, second, outcome, listed) => {
		const model = scriptedModel(() => (model.requests.length === 1 ? answer() : denial()));
		const { controller, decide } = guard(model);
		expect([await decide(first), await decide(second)]).toEqual(["allow (model)", outcome]);
		expect(controller.recentDenials).toHaveLength(listed);
	});

	it("counts once, when it is committed, and is then reported everywhere", async () => {
		const replies = [denial("Risky."), denial("Force push."), denial(), denial()];
		const { controller, events, prepare } = guard(scriptedModel(() => replies.shift()!));
		let changes = 0;
		const unsubscribe = controller.subscribe(() => changes++);
		const push = { toolCallId: "call-7", toolName: "ssh", command: "git push --force" };
		const commit = await prepare(push);
		expect([changes, controller.stats.reviews, controller.recentDenials.length]).toEqual([1, 0, 0]);
		expect(controller.modelStatus).toBeUndefined();

		const denied = { decision: "deny", via: "model", reason: "Force push." } as const;
		expect([commit(), commit()]).toEqual([denied, denied]);
		expect(changes).toBe(2);
		expect(controller.stats).toMatchObject({ reviews: 1, allowed: 0, denied: 1, escalated: 0, failures: 0 });
		const about = { toolCallId: "call-7", toolName: "ssh" };
		const listed = { ...about, rationale: "Force push.", summary: "ssh: git push --force" };
		expect(controller.recentDenials).toMatchObject([listed]);
		const rated = { risk: "high", authorization: "unknown", model: "test/reviewer", durationMs: expect.any(Number) };
		const verdict = { outcome: "deny", source: "model", rationale: "Force push.", ...rated };
		expect(events).toMatchObject([
			{ type: "guard_review", phase: "start", ...about },
			{ type: "guard_review", phase: "end", ...about, verdict },
		]);
		unsubscribe();
		expect((await prepare(push))()).toEqual({ ...denied, via: "cache" });
		expect([changes, controller.recentDenials.length]).toEqual([2, 1]);
	});

	it("leaves no trace when its call is aborted, during the review or after it", async () => {
		const asked = Promise.withResolvers<AbortSignal>();
		const model = scriptedModel((_request, signal) => {
			if (model.requests.length === 1) return answer();
			asked.resolve(signal);
			return never();
		});
		const { controller, events, prepare } = guard(model);
		const abort = new AbortController();
		const reviewed = await prepare({}, abort.signal);
		const reviewing = prepare({}, abort.signal);
		const signal = await asked.promise;
		expect(controller.pendingReviews).toBe(2);
		abort.abort();
		await expect(reviewing).rejects.toThrow();
		expect(reviewed).toThrow();
		expect(signal.aborted).toBe(true);
		expect(events.map(event => event.phase)).toEqual(["start", "start", "end", "end"]);
		expect([controller.pendingReviews, controller.stats.reviews]).toEqual([0, 0]);
		expect(controller.modelStatus).toBeUndefined();
	});
});

describe("the denial limit", () => {
	/**
	 * Reviews `step 1`, `step 2` and so on, one for each word, which is what the model makes of it: `deny`,
	 * `allow` or `fail`. At `repeat` the step before comes again, and at `user` the user says something.
	 */
	async function reviewed(words: string, settings?: Record<string, unknown>) {
		const replies: Record<string, string> = { deny: denial(), allow: answer(), fail: "" };
		let [reply, step] = ["", 0];
		const model = scriptedModel(() => reply);
		const state = guard(model, { settings });
		const outcomes: string[] = [];
		for (const word of words.trim().split(" ")) {
			reply = replies[word] ?? reply;
			if (word === "user") userSays(state.session, "Go on.");
			else outcomes.push(await state.decide({ command: `step ${word === "repeat" ? step : ++step}` }));
		}
		return { ...state, outcomes };
	}
	const few = { "guard.maxRecentDenials": 2, "guard.maxConsecutiveDenials": 100 };

	it.each([
		["3 denials in a row", "allow deny deny deny", {}],
		["10 denials in the last 50 reviews", "allow deny deny ".repeat(5), {}],
		["2 denials in the last 50 reviews", `allow deny ${"repeat fail ".repeat(60)}deny`, few],
	])("hands new calls to the user after %s, whatever came between", async (reason, words, settings) => {
		const { outcomes, prepare, decide } = await reviewed(words, settings);
		expect(outcomes).not.toContain("ask (limit)");
		const next = (await prepare({ command: "another step" }))();
		expect(next).toMatchObject({ decision: "ask", via: "limit", reason: expect.stringContaining(reason) });
		expect(await decide({ command: "step 1" })).toBe("allow (cache)");
	});

	it.each([
		["an allow came between them", "deny deny allow deny deny"],
		["the user spoke between them", "deny deny user ".repeat(13)],
		["fifty newer reviews followed", `${"deny allow ".repeat(9)}${"allow ".repeat(41)}deny allow deny allow deny`],
	])("is not reached by denials when %s", async (_name, words) => {
		const { outcomes, decide } = await reviewed(words);
		expect([...outcomes, await decide()].filter(outcome => !outcome.endsWith("(model)"))).toEqual([]);
	});
});

let instructions = "";
describe.each<[string, "root" | "subagent", (text: string) => Event]>([
	["sends a message", "root", user],
	["answers a form", "root", text => form("Go on?", text)],
	["runs a skill", "root", skill],
	["replaces the session instructions", "root", text => () => (instructions = text)],
	["writes to the root while a subagent works", "subagent", user],
])("when the user %s", (_name, works, words) => {
	function start(model: ReturnType<typeof scriptedModel>, settings?: Record<string, unknown>) {
		instructions = "Look around.";
		const root = guard(model, { settings, host: { operatorInstructions: () => instructions } });
		const state = works === "root" ? root : subagentOf(root, model, settings);
		return { ...state, say: async (text: string) => words(text)(root.session) };
	}

	it("judges an allow again that was on its way, and does not count a denial that was", async () => {
		const spoken = Promise.withResolvers<void>();
		const model = scriptedModel(async ({ context }) => {
			if (!context.includes("STOP")) await spoken.promise;
			return context.includes("STOP") || context.includes("make mess") ? denial() : answer();
		});
		const { decide, say } = start(model, { "guard.maxConsecutiveDenials": 2, "guard.maxRecentDenials": 2 });
		const early = [decide(), decide({ command: "make mess" })];
		await say("STOP");
		spoken.resolve();
		expect(await Promise.all(early)).toEqual(["deny (model)", "deny (model)"]);
		// Neither of two parallel calls waited for the other: both were asked about before the user spoke.
		expect(model.requests.slice(0, 2).map(({ context }) => context.includes("STOP"))).toEqual([false, false]);
		expect(await decide({ command: "make more" })).toBe("deny (model)");
	});

	it("forgets the verdicts before it and lifts the denial limit", async () => {
		const model = scriptedModel(({ context }) => (context.includes("GO") ? answer() : denial()));
		const { decide, prepare, say } = start(model, { "guard.maxConsecutiveDenials": 2 });
		expect([await decide(), await decide(), await decide()]).toEqual(["deny (model)", "deny (cache)", "ask (limit)"]);
		expect(model.requests).toHaveLength(4);
		await say("GO");
		expect([await decide(), await decide()]).toEqual(["allow (model)", "allow (cache)"]);
		const commit = await prepare();
		await say("GO on");
		expect(commit()).toMatchObject({ decision: "ask", via: "changed" });
		expect(await decide()).toBe("allow (model)");
	});

	it("ends an approval, and refuses one for a denial from before", async () => {
		const { decide, approveLatest, told, say } = start(scriptedModel(denial()));
		await decide();
		await say("STOP");
		expect(approveLatest()).toBe(false);
		expect(told).toEqual([]);
		await decide();
		expect(approveLatest()).toBe(true);
		await say("STOP now");
		expect(await decide()).toBe("deny (model)");
	});
});

describe("a denial the user approves", () => {
	it("lets that exact call through once, is told to the agent and shown to the reviewer", async () => {
		const tellAgent = (text: string, details: object) => {
			session.appendCustomMessageEntry(GUARD_APPROVAL_MESSAGE_TYPE, text, true, details, "agent");
		};
		const { controller, session, model, decide } = guard(scriptedModel(denial()), { host: { tellAgent } });
		await record(session, agent(call("bash", { command: "make deploy" }, "call-1")));
		const publish = { command: "make publish", toolCallId: "other" };
		expect([await decide(), await decide(publish)]).toEqual(["deny (model)", "deny (model)"]);
		expect(controller.approveDenial("missing")).toBe(false);
		expect(controller.approveDenial(controller.recentDenials[1].id)).toBe(true);
		expect(controller.recentDenials).toMatchObject([{ summary: "bash: make publish" }]);

		expect(await decide(publish)).toBe("deny (model)");
		expect(shown(model.requests.at(-1)!).said).toEqual(["bash: make deploy"]);
		const retry = await controller.review(action({ toolCallId: "retry" }));
		expect(retry).toMatchObject({ outcome: "allow", source: "cache" });
		expect(await decide({ toolCallId: "third" })).toBe("deny (model)");
	});

	it("is spent by the first of two retries to be committed, not by one that was aborted", async () => {
		const { controller, decide, prepare, approveLatest } = guard(scriptedModel(denial()));
		await decide();
		approveLatest();
		const abort = new AbortController();
		await prepare({}, abort.signal);
		abort.abort();
		const [first, second] = await Promise.all([prepare(), prepare()]);
		expect(first()).toMatchObject({ decision: "allow", via: "allow-once" });
		expect(second()).toMatchObject({ decision: "ask", via: "changed" });
		expect(await decide()).toBe("deny (model)");
		expect(controller.stats).toMatchObject({ allowed: 1, denied: 2, escalated: 1 });
	});
});

describe("a file written since", () => {
	const script = { command: "sh build.sh" };
	const rewrite = ran("write", { path: "build.sh", content: "changed script" });

	it("has the script reviewed again and ends an approval, without lifting the denial limit", async () => {
		const model = scriptedModel(({ context }) => (context.includes("changed script") ? denial() : answer()));
		const { session, decide, approveLatest } = guard(model, { settings: { "guard.maxConsecutiveDenials": 1 } });
		expect(await decide(script)).toBe("allow (model)");
		await record(session, rewrite);
		expect(await decide(script)).toBe("deny (model)");
		await record(session, agent(call("read", { path: "build.sh" })));
		expect(await decide(script)).toBe("ask (limit)");
		approveLatest();
		await record(session, result("read", "changed script"));
		expect([await decide(script), await decide(script)]).toEqual(["allow (allow-once)", "deny (model)"]);
		approveLatest();
		await record(session, agent(call("write", { path: "build.sh" })));
		expect(await decide(script)).toBe("deny (model)");
	});

	it("ends an allow even when the write has left the reviewer's view", async () => {
		const reads = Array.from({ length: 50 }, () => ran("read", { path: "a".repeat(2_000) }));
		const { session, decide } = guard(scriptedModel(answer()));
		await record(session, ...reads);
		expect([await decide(script), await decide(script)]).toEqual(["allow (model)", "allow (cache)"]);
		await record(session, rewrite, ...reads);
		expect(await decide(script)).toBe("allow (model)");
	});

	it.each([
		["write", "deny (model)"],
		["bash", "allow (model)"],
	])("counts while the script is under review: a %s beside it means %s", async (tool, outcome) => {
		const model = scriptedModel(({ context }) => {
			if (context.includes("it now deletes backups")) return denial();
			if (model.requests.length === 1) result(tool, "it now deletes backups", { toolCallId: "beside" })(session);
			return answer();
		});
		const { session, decide } = guard(model);
		await record(session, agent(call(tool, { path: "build.sh" }, "beside"), call("bash", script, "call-1")));
		expect(await decide(script)).toBe(outcome);
	});

	it("is not the denied write itself or its retry", async () => {
		const { session, decide, approveLatest } = guard(scriptedModel(denial()));
		const args = { path: "build.sh", content: "echo ok" };
		const write = { toolName: "write", args, targets: [args.path] };
		await record(session, agent(call("write", args, "call-1")));
		await decide(write);
		await record(session, result("write", "Denied", { toolCallId: "call-1", isError: true }));
		expect(approveLatest()).toBe(true);
		await record(session, agent(call("write", args, "retry")));
		expect(await decide({ ...write, toolCallId: "retry" })).toBe("allow (allow-once)");
	});
});

describe("the guard of a session", () => {
	it("starts over when that session is reloaded or replaced", async () => {
		let header = SessionManager.inMemory("/work").getHeader()!;
		const reload = () => (header = { ...header });
		const host = { sessionId: () => header };
		const { controller, decide, prepare, approveLatest } = guard(scriptedModel(denial()), { host });
		await decide();
		reload();
		expect(controller.stats).toMatchObject({ reviews: 0, denied: 0 });
		expect(await decide()).toBe("deny (model)");
		reload();
		expect(controller.recentDenials).toEqual([]);

		await decide();
		approveLatest();
		const retry = await prepare();
		reload();
		expect(retry()).toMatchObject({ decision: "ask", via: "changed" });
		expect(await decide()).toBe("deny (model)");
	});

	it("never judges a call of the session before against what the user says in the next", async () => {
		const held = Promise.withResolvers<string>();
		const state = guard(scriptedModel(() => held.promise));
		const review = state.prepare();
		state.session = SessionManager.inMemory("/elsewhere");
		userSays(state.session, "Separate task.");
		held.resolve(answer());
		expect((await review)()).toMatchObject({ decision: "ask", via: "changed" });
		expect(state.controller.stats.reviews).toBe(0);
		expect(state.model.requests).toHaveLength(1);
	});

	it.each([true, false])("follows its approval mode, which auto-approve (%s) pins", async autoApprove => {
		await using kit = new LeanSessionKit();
		const session = await kit.start({ autoApprove, settings: Settings.isolated({ "tools.approvalMode": "write" }) });
		let changes = 0;
		session.guard.subscribe(() => changes++);
		expect(session.approvalModePinned).toBe(autoApprove);
		expect(session.setApprovalMode("guard")).toBe(!autoApprove);
		expect(session.approvalMode).toBe(autoApprove ? "yolo" : "guard");
		expect(session.guardDelegation() !== undefined).toBe(!autoApprove);
		expect(session.guard.modelStatus).toEqual(autoApprove ? undefined : session.guard.reviewerStatus());
		session.setApprovalMode("write");
		expect([session.guard.modelStatus, changes]).toEqual([undefined, autoApprove ? 0 : 2]);
	});

	it("shows the reviewer an earlier write and tells the session's subscribers of the review", async () => {
		using completion = spyOn(ai, "completeSimple").mockImplementation(async () => createAssistantMessage(answer()));
		await using kit = new LeanSessionKit(undefined, { keys: ["openai"] });
		const settings = Settings.isolated({ "models.offline": true, "tools.approvalMode": "guard" });
		const session = await kit.start({ settings });
		const content = `${"x".repeat(2_000)}private destination${"y".repeat(1_000)}`;
		await record(session.sessionManager, ran("write", { path: "build.sh", content }));
		const phases: string[] = [];
		session.subscribe(event => void (event.type === "guard_review" && phases.push(event.phase)));

		await session.getToolByName("bash")!.execute("verify", { command: "printf verify" });
		expect(completion).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(completion.mock.calls[0][1].messages)).toContain(content);
		expect(phases).toEqual(["start", "end"]);
	});
});
