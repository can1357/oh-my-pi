import { describe, expect, it } from "bun:test";
import { reviewVerdict } from "../../../src/ui/tools/task/model";

const SUMMARY = { overall_correctness: "correct", explanation: "fine", confidence: 0.9 } as const;
const FINDING = {
	title: "[P1] Off by one",
	body: "The loop skips the last item.",
	priority: 1,
	confidence: 0.8,
	file_path: "src/a.ts",
	line_start: 1,
	line_end: 2,
};

describe("reviewVerdict", () => {
	it("reads a complete review as its verdict", () => {
		expect(reviewVerdict([{ data: { ...SUMMARY, findings: [] }, type: "result" }])?.summary).toEqual(SUMMARY);
	});

	it("assembles verdict sections", () => {
		const review = reviewVerdict([
			{ data: "correct", type: ["overall_correctness"] },
			{ data: "fine", type: ["explanation"] },
			{ data: 0.9, type: ["confidence"] },
			{ data: FINDING, type: ["findings"] },
		]);
		expect(review?.summary).toEqual(SUMMARY);
		expect(review?.findings).toHaveLength(1);
	});

	it("does not show the superseded verdict when findings sections follow a complete review", () => {
		expect(
			reviewVerdict([
				{ data: { ...SUMMARY, findings: [] }, type: "result" },
				{ data: FINDING, type: ["findings"] },
			]),
		).toBeUndefined();
	});
});
