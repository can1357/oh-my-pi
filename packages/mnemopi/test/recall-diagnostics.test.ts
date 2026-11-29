import { describe, expect, it } from "bun:test";
import { explainRecallDiagnostics, RecallDiagnostics } from "@oh-my-pi/pi-mnemopi/core/recall-diagnostics";

describe("recall diagnostics counters", () => {
	it("records tier hits, fallback usage, calls, and rates", () => {
		const diag = new RecallDiagnostics();
		expect(diag.snapshot().totals).toMatchObject({ calls: 0, wm_fallback_rate: 0, em_fallback_rate: 0 });
		diag.recordTierHits("wm_fts", 5);
		diag.recordTierHits("wm_fts", 3);
		diag.recordTierHits("wm_fts", 0);
		diag.recordFallbackUsed({ wm: true });
		diag.recordFallbackUsed({ em: true });
		diag.recordFallbackUsed({ wm: true, em: true });
		diag.recordCall();
		diag.recordCall();
		diag.recordCall({ trulyEmpty: true });

		const snapshot = diag.snapshot();
		expect(snapshot.by_tier.wm_fts).toEqual({ total_hits: 8, calls_with_hits: 2 });
		expect(snapshot.totals).toMatchObject({
			calls_using_wm_fallback: 2,
			calls_using_em_fallback: 2,
			calls: 3,
			calls_truly_empty: 1,
		});
		expect(diag.fallbackRate().wm).toBeCloseTo(2 / 3);
		expect(diag.fallbackRate().em).toBeCloseTo(2 / 3);
	});

	it("rejects invalid records and clamps race-shaped fallback rates", () => {
		const diag = new RecallDiagnostics();
		expect(() => diag.recordTierHits("bogus", 1)).toThrow("unknown recall tier");
		expect(() => diag.recordTierHits("wm_fts", -1)).toThrow("hit_count must be >= 0");
		for (let i = 0; i < 5; i++) diag.recordFallbackUsed({ wm: true });
		diag.recordCall();
		expect(diag.fallbackRate().wm).toBe(1);
		expect(diag.snapshot().totals.wm_fallback_rate).toBe(1);
	});

	it("explains whether signal came from primary paths or fallback", () => {
		const diag = new RecallDiagnostics();
		diag.recordTierHits("wm_fts", 2);
		diag.recordTierHits("wm_fallback", 1);
		diag.recordFallbackUsed({ wm: true });
		diag.recordCall({ trulyEmpty: false });
		const lines = explainRecallDiagnostics(diag.snapshot());
		expect(lines.some(line => line.includes("WM fallback used on 1/1 calls"))).toBe(true);
		expect(lines.some(line => line.includes("wm_fts: 2 kept hits"))).toBe(true);
	});
});
