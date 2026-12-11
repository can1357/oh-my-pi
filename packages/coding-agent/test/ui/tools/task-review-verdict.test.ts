import { describe, expect, it } from "bun:test";
import { reviewVerdict, standingYields } from "../../../src/ui/tools/task/model";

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

	it("does not show the superseded verdict when a complete non-verdict object follows it", () => {
		expect(
			reviewVerdict([
				{ data: { ...SUMMARY, findings: [] }, type: "result" },
				{ data: { notes: "later" }, type: "result" },
			]),
		).toBeUndefined();
	});

	it("keeps the verdict when only an aborted section follows it", () => {
		const review = reviewVerdict([
			{ data: { ...SUMMARY, findings: [] }, type: "result" },
			{ data: FINDING, type: ["findings"], status: "aborted" },
		]);
		expect(review?.summary).toEqual(SUMMARY);
	});

	it("falls back to a legacy verdict object the strict shape rejects", () => {
		const legacy = { overall_correctness: "patch is correct", explanation: "fine", confidence: "high" };
		expect(reviewVerdict([{ data: legacy }])?.summary).toBe(legacy as never);
	});

	it("shows no verdict for sections that omit the explanation and confidence", () => {
		expect(
			reviewVerdict([
				{ data: "correct", type: ["overall_correctness"] },
				{ data: FINDING, type: ["findings"] },
			]),
		).toBeUndefined();
	});
});

describe("standingYields", () => {
	const complete = { data: { ...SUMMARY, findings: [] }, type: "result" };
	const finding = { data: FINDING, type: ["findings"] };

	it("drops yields before the last complete result when sections follow it", () => {
		expect(standingYields([complete, finding])).toEqual([finding]);
	});

	it("keeps only the complete result when nothing follows it", () => {
		expect(standingYields([finding, complete])).toEqual([complete]);
	});

	it("keeps the complete result when only a data-less finalize follows it", () => {
		const finalize = { type: "result" };
		expect(standingYields([finding, complete, finalize])).toEqual([complete]);
	});

	it("keeps the complete result when only an aborted section follows it", () => {
		const aborted = { type: ["findings"], status: "aborted" };
		expect(standingYields([complete, aborted])).toEqual([complete]);
	});

	it("keeps the complete result when only a section without a label follows it", () => {
		const unlabelled = { data: FINDING, type: [" "] };
		expect(standingYields([complete, unlabelled])).toEqual([complete]);
	});

	it("keeps every yield when no complete result exists", () => {
		expect(standingYields([finding, finding])).toEqual([finding, finding]);
	});
});
