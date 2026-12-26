/** @jsxImportSource @oh-my-pi/pi-tui */
/** Message times: an age for a terminal that draws past moments, else the host's time with its zone. */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { createRoot, signal, type UiNode } from "@oh-my-pi/pi-tui";
import * as host from "@oh-my-pi/pi-tui/host";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { USAGE_ITEMS } from "../../src/modes/view-model/overlays/usage-row";
import { UsageRow, usageMetrics } from "../../src/ui/overlays/panels/usage-row";
import { UserMessage } from "../../src/ui/transcript/messages/user-message";
import { hostZone } from "../../src/utils/host-time";

const AT = new Date(2026, 11, 24, 14, 32, 5).getTime();
const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });
const usage = { input: 100, output: 500, cacheRead: 0, cacheWrite: 0 };
const request = { usage, timestamp: AT, items: new Set(USAGE_ITEMS) };

function describeBoth(ago: boolean): { user: string; row: string } {
	const drawn = signal(ago);
	vi.spyOn(host, "pinnedNativeFeature").mockImplementation(() => drawn);
	const tree = createRoot(() => (
		<col>
			<UserMessage model={{ richText: ["hi"], timestamp: AT, actions: true, hour12: false }} />
			<UsageRow {...request} hour12={false} />
		</col>
	)) as unknown as UiNode;
	const [user, row] = tree.children().map(child => JSON.stringify(describeTree(child as UiNode, env)));
	return { user: user!, row: row! };
}

afterEach(() => vi.restoreAllMocks());

describe("message times", () => {
	test("a terminal that draws past moments gets no finished clock text", () => {
		const { user, row } = describeBoth(true);
		for (const text of [user, row]) {
			expect(text).toContain('"k":"elapsed"');
			expect(text).toContain('"format":"ago"');
			expect(text).not.toContain("14:32");
		}
	});

	test("any other native terminal gets the host's time with its zone and no unknown format", () => {
		const { user, row } = describeBoth(false);
		for (const text of [user, row]) {
			expect(text).toContain(`14:32 ${hostZone(AT)}`);
			expect(text).not.toContain("elapsed");
		}
	});

	test("the plain terminal strip carries the exact time and its zone", () => {
		expect(usageMetrics(request)[0]?.value).toBe(`2026-12-24 14:32:05 ${hostZone(AT)}`);
	});

	test("the zone name follows daylight saving and a changed TZ", () => {
		const winter = Date.UTC(2026, 0, 2);
		const summer = Date.UTC(2026, 6, 2);
		const named = (timeZone: string, ms: number) =>
			new Intl.DateTimeFormat([], { timeZone, timeZoneName: "short" })
				.formatToParts(ms)
				.find(part => part.type === "timeZoneName")!.value;
		const previous = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
		try {
			for (const zone of ["America/Los_Angeles", "Europe/Berlin", "America/Los_Angeles"]) {
				process.env.TZ = zone;
				expect([hostZone(winter), hostZone(summer)]).toEqual([named(zone, winter), named(zone, summer)]);
				expect(hostZone(winter)).not.toBe(hostZone(summer));
			}
		} finally {
			process.env.TZ = previous;
		}
	});
});
