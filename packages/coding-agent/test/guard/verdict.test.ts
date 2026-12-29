import { describe, expect, it } from "bun:test";
import { answer, denial, review, scriptedModel } from "./harness";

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

	it("keeps a refusal when the confirmation request fails", async () => {
		const model = scriptedModel(() => {
			if (model.requests.length > 2) throw new Error("503");
			return denial("Leaks a key.");
		});
		expect((await review({ model })).verdict).toMatchObject({ outcome: "deny", rationale: "Leaks a key." });
	});
});
