import { describe, expect, it } from "bun:test";
import { googleDecisionsWire } from "../src/judgment/google-decisions";
import { openaiDecisionsWire } from "../src/judgment/openai-decisions";
import type { JudgmentRequest } from "../src/judgment/types";

// Computed keys create own properties; `{ __proto__: x }` would set the prototype instead.
const PROTO_ID = "__proto__";

describe("Google Decisions decode", () => {
	const request: JudgmentRequest = {
		state: "ticket",
		questions: {
			[PROTO_ID]: { type: "noul", instructions: "Is it urgent?" },
			normal: { type: "noul", instructions: "Is it damaged?" },
		},
	};

	it("keeps a __proto__ question id as an own answer key", () => {
		const payload = JSON.parse(
			'{"answers":{"q0":{"type":"noul","noul":0.9,"confidence":0.9},"q1":{"type":"noul","noul":0.1,"confidence":0.1}}}',
		);
		const answers = googleDecisionsWire.decode(payload, request)?.answers;

		expect(Object.keys(answers ?? {}).sort()).toEqual([PROTO_ID, "normal"]);
		expect(answers?.[PROTO_ID]).toEqual({ type: "noul", noul: 0.9 });
		expect(answers?.normal).toEqual({ type: "noul", noul: 0.1 });
	});

	it("decodes a normal batch unchanged", () => {
		const normal: JudgmentRequest = {
			state: "ticket",
			questions: {
				urgent: { type: "noul", instructions: "Is it urgent?" },
				damaged: { type: "noul", instructions: "Is it damaged?" },
			},
		};
		const payload = JSON.parse(
			'{"answers":{"q0":{"type":"noul","noul":0.9,"confidence":0.9},"q1":{"type":"noul","noul":0.1,"confidence":0.1}}}',
		);
		const answers = googleDecisionsWire.decode(payload, normal)?.answers;

		expect(Object.keys(answers ?? {})).toEqual(["urgent", "damaged"]);
		expect(answers?.urgent).toEqual({ type: "noul", noul: 0.9 });
		expect(answers?.damaged).toEqual({ type: "noul", noul: 0.1 });
	});
});

describe("OpenAI Decisions decode", () => {
	const request: JudgmentRequest = {
		state: "ticket",
		questions: {
			[PROTO_ID]: { type: "noul", instructions: "Is it urgent?" },
			normal: { type: "noul", instructions: "Is it damaged?" },
		},
	};

	it("keeps a __proto__ question id as an own answer key", () => {
		const payload = JSON.parse(
			'{"answers":[{"type":"predicate","name":"__proto__","probability":0.9},{"type":"predicate","name":"normal","probability":0.1}]}',
		);
		const answers = openaiDecisionsWire.decode(payload, request)?.answers;

		expect(Object.keys(answers ?? {}).sort()).toEqual([PROTO_ID, "normal"]);
		expect(answers?.[PROTO_ID]).toEqual({ type: "noul", noul: 0.9 });
		expect(answers?.normal).toEqual({ type: "noul", noul: 0.1 });
	});

	it("decodes a normal batch unchanged", () => {
		const payload = JSON.parse(
			'{"answers":[{"type":"predicate","name":"urgent","probability":0.9},{"type":"predicate","name":"damaged","probability":0.1}]}',
		);
		const answers = openaiDecisionsWire.decode(payload, {
			state: "ticket",
			questions: {
				urgent: { type: "noul", instructions: "Is it urgent?" },
				damaged: { type: "noul", instructions: "Is it damaged?" },
			},
		})?.answers;

		expect(Object.keys(answers ?? {})).toEqual(["urgent", "damaged"]);
		expect(answers?.urgent).toEqual({ type: "noul", noul: 0.9 });
		expect(answers?.damaged).toEqual({ type: "noul", noul: 0.1 });
	});
});
