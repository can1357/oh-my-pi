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

	it("releases the held text unchanged when the field switches", () => {
		const hold = new EncryptedTraceHold();
		expect(hold.push("reasoning", "rt1.0.QUJD")).toEqual([]);
		expect(hold.push("reasoning_content", "Separate thought")).toEqual([
			thinking("rt1.0.QUJD"),
			{ type: "thinking", field: "reasoning_content", text: "Separate thought" },
		]);
		expect(hold.push("reasoning", "REVGRw==")).toEqual([{ type: "thinking", field: "reasoning", text: "REVGRw==" }]);
		expect(hold.holding).toBe(false);
	});

	it("seals both traces of one delta separated by a newline", () => {
		const second = "rt1.1.WFlaWQ==";
		expect(run(`${trace}\n${second}`)).toEqual([sealed(trace), thinking("\n"), sealed(second)]);
	});

	it("gives the same output for one delta and per-character deltas", () => {
		const text = `${trace}\n${"rt1.1.WFlaWQ=="} tail`;
		const whole = run(text);
		const perCharacter = run(...text.split(""));
		const flatten = (released: HeldReasoningRelease[]) => {
			const merged: string[] = [];
			for (const item of released) {
				const label = item.type === "trace" ? `T:${item.data}` : `K:${item.field}:${item.text}`;
				const last = merged.at(-1);
				if (last?.startsWith(`K:${item.type === "thinking" ? item.field : ""}:`) && item.type === "thinking") {
					merged[merged.length - 1] = last + item.text;
				} else merged.push(label);
			}
			return merged;
		};
		expect(flatten(perCharacter)).toEqual(flatten(whole));
		expect(whole.some(item => item.type === "thinking" && item.text.includes("rt1"))).toBe(false);
	});

	it("releases an over-long version header instead of holding it", () => {
		const started = performance.now();
		const released = run(`rt1.${"9".repeat(20_000)}`);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(released.flatMap(item => (item.type === "thinking" ? [item.text] : [])).join("")).toBe(
			`rt1.${"9".repeat(20_000)}`,
		);
	});

	it("pins that an unpadded trace absorbs base64 characters that follow it", () => {
		expect(run("rt1.0.QUJD", "Hello world")).toEqual([sealed("rt1.0.QUJDHello"), thinking(" world")]);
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

describe("EncryptedTraceHold field switches and rescan", () => {
	it("seals a complete trace on a field switch instead of releasing it", () => {
		const hold = new EncryptedTraceHold();
		expect(hold.push("reasoning", trace)).toEqual([]);
		expect(hold.push("reasoning_content", "plain")).toEqual([
			sealed(trace),
			{ type: "thinking", field: "reasoning_content", text: "plain" },
		]);
	});

	it("releases a partial trace as thinking on a field switch", () => {
		const hold = new EncryptedTraceHold();
		hold.push("reasoning", "rt1.0.QUJD");
		expect(hold.push("reasoning_content", "plain")).toEqual([
			thinking("rt1.0.QUJD"),
			{ type: "thinking", field: "reasoning_content", text: "plain" },
		]);
	});

	it("holds a trace header split across deltas after plain text", () => {
		expect(run("think\nrt1", ".0.QUJDREVGRw==")).toEqual(run("think\nrt1.0.QUJDREVGRw=="));
	});

	it("does not start a trace mid-word", () => {
		expect(run("use smart1.2.3 here")).toEqual([thinking("use smart1.2.3 here")]);
	});

	it("reports an over-long header in linear time across one-character deltas", () => {
		const started = performance.now();
		const released = run(...`rt1.${"9".repeat(20_000)}`.split(""));
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(released.flatMap(item => (item.type === "thinking" ? [item.text] : [])).join("")).toBe(
			`rt1.${"9".repeat(20_000)}`,
		);
	});
});

describe("EncryptedTraceHold split invariance", () => {
	/** Text that looks like it could start traces without being one, plus real padded traces. */
	const samples = [
		"think\nrt1.0.QUJDREVGRw==",
		`${trace}\n${"rt1.1.WFlaWQ=="} tail`,
		"plain r rt rt1 rt1. rt1.2 rt1.2. rt1.2.QUJD end",
		"use smart1.2.3 here\nrt1.3.QUJD",
		`before ${"rt1.0.QUJDREVGRw=="} middle ${"rt1.9.WFlaWQ=="} after`,
	];
	/** A deterministic splitter: every k-way split, capped so the run stays quick. */
	function* splits(text: string, ways: number): Generator<string[]> {
		const cutPoints = (start: number, remaining: number): number[][] => {
			if (remaining === 1) return [[text.length]];
			const out: number[][] = [];
			for (let cut = start + 1; cut <= text.length; cut++) {
				for (const rest of cutPoints(cut, remaining - 1)) out.push([cut, ...rest]);
			}
			return out;
		};
		for (const cuts of cutPoints(0, ways)) {
			const pieces: string[] = [];
			let from = 0;
			for (const cut of cuts) {
				pieces.push(text.slice(from, cut));
				from = cut;
			}
			yield pieces;
		}
	}
	/** Release texts merged per field, traces kept whole, so chunking does not change the comparison. */
	const normalized = (released: HeldReasoningRelease[]) => {
		const merged: string[] = [];
		for (const item of released) {
			if (item.type === "trace") {
				merged.push(`T:${item.data}`);
				continue;
			}
			const last = merged.at(-1);
			if (last?.startsWith(`K:${item.field}:`)) merged[merged.length - 1] = `${last}${item.text}`;
			else merged.push(`K:${item.field}:${item.text}`);
		}
		return merged;
	};
	for (const text of samples) {
		for (const ways of [2, 3]) {
			it(`gives the same output for every ${ways}-way split of ${JSON.stringify(text.slice(0, 24))}`, () => {
				const whole = normalized(run(text));
				for (const pieces of splits(text, ways)) {
					if (JSON.stringify(normalized(run(...pieces))) !== JSON.stringify(whole)) {
						throw new Error(`split ${JSON.stringify(pieces)} differs`);
					}
				}
			});
		}
	}
});
