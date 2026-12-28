import { afterEach, describe, expect, it } from "bun:test";
import {
	configureRecallFeatures,
	enhancedRecallEnabled,
	polyphonicRecallEnabled,
	proactiveLinkingEnabled,
} from "@oh-my-pi/pi-mnemopi/config";
import { polyphonicRecallIsEnabled } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { isEnhancedRecallEnabled, isQueryCacheEnabled } from "@oh-my-pi/pi-mnemopi/core/query-cache";

const FEATURES = [
	["polyphonicRecall", "MNEMOPI_POLYPHONIC_RECALL", polyphonicRecallEnabled, polyphonicRecallIsEnabled],
	["enhancedRecall", "MNEMOPI_ENHANCED_RECALL", enhancedRecallEnabled, isEnhancedRecallEnabled],
	["proactiveLinking", "MNEMOPI_PROACTIVE_LINKING", proactiveLinkingEnabled, undefined],
] as const;
const reset = () =>
	configureRecallFeatures({ polyphonicRecall: false, enhancedRecall: false, proactiveLinking: false });
afterEach(reset);

describe("recall feature precedence", () => {
	it.each(FEATURES)("uses environment, instance, then host setting for %s", (flag, env, enabled, active) => {
		for (const host of [false, true]) {
			configureRecallFeatures({ [flag]: host });
			expect(enabled({})).toBe(host);
			const explicit = { [env]: host ? "0" : "1" };
			expect(enabled(explicit)).toBe(!host);
			if (active) {
				expect(active({}, !host)).toBe(!host);
				expect(active(explicit, host)).toBe(!host);
			}
		}
		for (const [other, , read] of FEATURES) expect(read({})).toBe(other === flag);
	});

	it("preserves other flags on partial configuration and requires the per-call cache gate", () => {
		configureRecallFeatures({ polyphonicRecall: true });
		configureRecallFeatures({ enhancedRecall: true });
		expect(polyphonicRecallEnabled({})).toBe(true);
		expect(isQueryCacheEnabled(false, {})).toBe(false);
		expect(isQueryCacheEnabled(true, {})).toBe(true);
		expect(isQueryCacheEnabled(true, {}, false)).toBe(false);
		expect(isQueryCacheEnabled(true, { MNEMOPI_ENHANCED_RECALL: "1" }, false)).toBe(true);
		expect(isQueryCacheEnabled(true, { MNEMOPI_ENHANCED_RECALL: "0" }, true)).toBe(false);
	});
});
