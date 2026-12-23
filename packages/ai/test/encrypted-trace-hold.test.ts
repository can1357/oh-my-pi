import { describe, expect, it } from "bun:test";
import { EncryptedTraceHold, type HeldReasoningRelease } from "../src/utils/encrypted-trace-hold";
import type { ReasoningField } from "../src/utils/reasoning-source";

const trace = "rt1.0.QUJDREVGRw==";

/** Feeds `[field, delta]` pairs, ends the run, and returns everything released. */
function run(...deltas: Array<string | [ReasoningField, string]>): HeldReasoningRelease[] {
	const hold = new EncryptedTraceHold();
	const released = deltas.flatMap(delta =>
		typeof delta === "string" ? hold.push("reasoning", delta) : hold.push(...delta),
	);
	return [...released, ...hold.end()];
}

const thinking = (text: string, field: ReasoningField = "reasoning"): HeldReasoningRelease => ({
	type: "thinking",
	field,
	text,
});
const sealed = (data: string): HeldReasoningRelease => ({ type: "trace", data });

describe("EncryptedTraceHold", () => {
	it("seals a run that is one trace, however it is chunked", () => {
		expect(run(trace)).toEqual([sealed(trace)]);
		expect(run("rt1.0.QUJD", "REVGRw==")).toEqual([sealed(trace)]);
		expect(run(...trace.split(""))).toEqual([sealed(trace)]);
	});

	it("streams a run as thinking from the first character that cannot extend a trace", () => {
		const hold = new EncryptedTraceHold();
		expect(hold.push("reasoning", "rt")).toEqual([]);
		expect(hold.push("reasoning", "1.5 hours")).toEqual([thinking("rt1.5 hours")]);
		expect(hold.push("reasoning", " rt1.0.QUJD")).toEqual([thinking(" rt1.0.QUJD")]);
		expect(hold.end()).toEqual([]);
	});

	it("keeps a run that is not only a trace as thinking", () => {
		expect(run(trace, " so the answer is")).toEqual([thinking(`${trace} so the answer is`)]);
		expect(run(`${trace}\n${"rt1.1.WFlaWQ=="}`)).toEqual([thinking(`${trace}\n${"rt1.1.WFlaWQ=="}`)]);
		expect(run("Consider rt1.0.QUJD")).toEqual([thinking("Consider rt1.0.QUJD")]);
	});

	it("releases a run that ends before any trace body as thinking", () => {
		expect(run("rt1.0.")).toEqual([thinking("rt1.0.")]);
		expect(run("r")).toEqual([thinking("r")]);
	});

	it("stores a trace mirrored on two fields once, even when one field lags", () => {
		expect(run(["reasoning", trace], ["reasoning_content", trace])).toEqual([sealed(trace)]);
		expect(run(["reasoning", trace], ["reasoning_content", "rt1.0.QU"])).toEqual([sealed(trace)]);
		expect(run(["reasoning_content", "rt1."], ["reasoning", trace])).toEqual([sealed(trace)]);
	});

	it("classifies independent fields separately", () => {
		const hold = new EncryptedTraceHold();
		expect(hold.push("reasoning", "rt1.0.QUJD")).toEqual([]);
		expect(hold.push("reasoning_content", "Separate thought")).toEqual([
			thinking("Separate thought", "reasoning_content"),
		]);
		expect(hold.push("reasoning", "REVGRw==")).toEqual([]);
		expect(hold.end()).toEqual([sealed(trace)]);
	});

	it("starts a fresh run after end", () => {
		const hold = new EncryptedTraceHold();
		expect(hold.push("reasoning", "prose")).toEqual([thinking("prose")]);
		expect(hold.end()).toEqual([]);
		expect(hold.push("reasoning", trace)).toEqual([]);
		expect(hold.end()).toEqual([sealed(trace)]);
	});

	it("holds a long trace fragmented into one-character deltas in linear time", () => {
		const long = `rt1.${"9".repeat(20_000)}.${"QUJD".repeat(50_000)}`;
		const started = performance.now();
		const released = run(...long.split(""));
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(released).toEqual([sealed(long)]);
	});
});
