import { describe, expect, it } from "bun:test";
import { EncryptedTraceHold, type HeldReasoningRelease } from "../src/utils/encrypted-trace-hold";

const trace = "rt1.0.QUJDREVGRw==";

/** Feeds every delta, then flushes, and returns everything released. */
function run(...deltas: string[]): HeldReasoningRelease[] {
	const hold = new EncryptedTraceHold();
	const released = deltas.flatMap(delta => hold.push("reasoning", delta));
	return [...released, ...hold.flush()];
}

const thinking = (text: string): HeldReasoningRelease => ({ type: "thinking", field: "reasoning", text });
const sealed = (data: string): HeldReasoningRelease => ({ type: "trace", data });

describe("EncryptedTraceHold", () => {
	it("seals a trace split across deltas, ending at its padding", () => {
		expect(run("rt1.0.QUJD", "REVGRw==")).toEqual([sealed(trace)]);
	});

	it("keeps both `=` of a split `==` padding and releases the prose behind them", () => {
		expect(run("rt1.0.QUJDREVGRw=", "= then prose")).toEqual([sealed(trace), thinking(" then prose")]);
	});

	it("ends a single-`=` trace at its padding even when prose starting with `=` follows", () => {
		expect(run("rt1.0.QUJDREU==x")).toEqual([sealed("rt1.0.QUJDREU="), thinking("=x")]);
	});

	it("seals a trace before plain reasoning in the same or a later delta", () => {
		expect(run(`${trace}plain`)).toEqual([sealed(trace), thinking("plain")]);
		expect(run(trace, "plain", " followup")).toEqual([sealed(trace), thinking("plain"), thinking(" followup")]);
	});

	it("seals a trace before a second trace", () => {
		const second = "rt1.1.WFlaWQ==";
		expect(run(trace + second)).toEqual([sealed(trace), sealed(second)]);
		expect(run(trace, second)).toEqual([sealed(trace), sealed(second)]);
	});

	it("seals an unpadded trace at the first character that cannot extend it", () => {
		expect(run("rt1.0.QUJD", " and prose")).toEqual([sealed("rt1.0.QUJD"), thinking(" and prose")]);
	});

	it("releases a false start unchanged, piece by piece", () => {
		expect(run("rt", "1.5 hours")).toEqual([thinking("rt"), thinking("1.5"), thinking(" hours")]);
		expect(run("plain text")).toEqual([thinking("plain text")]);
	});

	it("releases a header with no body as thinking at flush", () => {
		expect(run("rt1.0.")).toEqual([thinking("rt1.0.")]);
	});

	it("keeps a trace whole when it continues on another field", () => {
		const hold = new EncryptedTraceHold();
		expect(hold.push("reasoning", "rt1.0.QUJD")).toEqual([]);
		expect(hold.push("reasoning_content", "REVGRw==")).toEqual([]);
		expect(hold.flush()).toEqual([sealed(trace)]);
		expect(hold.holding).toBe(false);
	});

	it("releases a false start under the field each piece arrived on", () => {
		const hold = new EncryptedTraceHold();
		hold.push("reasoning", "rt");
		expect(hold.push("reasoning_content", "!")).toEqual([
			{ type: "thinking", field: "reasoning", text: "rt" },
			{ type: "thinking", field: "reasoning_content", text: "!" },
		]);
	});
});
