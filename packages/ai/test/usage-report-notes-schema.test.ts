import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { usageReportSchema } from "@oh-my-pi/pi-ai";
import { usageResponseSchema } from "@oh-my-pi/pi-ai/auth-broker/wire-schemas";

const PROVIDER_NOTE = "Usage data can be delayed by up to five minutes.";

function reportWithNotes() {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5 Hour",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
				amount: { usedFraction: 0.25, remainingFraction: 0.75, unit: "percent" },
				status: "ok",
			},
		],
		notes: [PROVIDER_NOTE],
		metadata: { planType: "Pro" },
	};
}

// #3268: both local and broker /v1/usage schemas must preserve report-level fields.
function decodedReports(report: unknown) {
	const local = usageReportSchema(report);
	const brokered = usageResponseSchema({ generatedAt: 1, reports: [report] });
	if (local instanceof type.errors || brokered instanceof type.errors)
		throw new Error("Expected valid local and broker reports");
	return [local, brokered.reports[0]];
}

it("accepts Z.AI credits and preserves provider-level notes in both schema copies (#3268)", () => {
	const report = reportWithNotes();
	const limit = report.limits[0];
	const credits = { ...limit, amount: { used: 1438, limit: 12000, usedFraction: 0.11, unit: "credits" } };
	for (const decoded of decodedReports({ ...report, limits: [credits] })) {
		expect(decoded?.notes).toEqual([PROVIDER_NOTE]);
		expect(decoded?.limits[0]?.amount.unit).toBe("credits");
	}
});

it("preserves normalized reset eligibility and credit metadata in both schema copies", () => {
	const report = {
		...reportWithNotes(),
		resetCredits: {
			availableCount: 2,
			redeemableCount: 2,
			nextCreditId: "grant_1",
			eligible: true,
			cooldownUntil: "2099-09-28T00:00:00.000Z",
			credits: [
				{
					id: "grant_1",
					title: "Anytime reset",
					program: "cedar_ember",
					remainingCount: 2,
					usable: true,
					requiresLimit: false,
					clears: ["anthropic:5h", "anthropic:7d:opus"],
					blocking: ["anthropic:7d"],
					usedFractions: { "anthropic:5h": 1, "anthropic:7d": 0.75 },
					grantedAt: "2026-09-01T00:00:00.000Z",
					expiresAt: "2099-10-01T00:00:00.000Z",
					status: "available",
				},
			],
		},
	};

	for (const decoded of decodedReports(report)) expect(decoded?.resetCredits).toEqual(report.resetCredits);
});

it.each([null, { available: "false" }, { available: false, reason: null }])(
	"rejects invalid priority entitlement %p in local and broker reports",
	priorityEntitlement => {
		const report = { ...reportWithNotes(), priorityEntitlement };
		expect(usageReportSchema(report)).toBeInstanceOf(type.errors);
		expect(usageResponseSchema({ generatedAt: 1, reports: [report] })).toBeInstanceOf(type.errors);
	},
);

it("preserves a known priority entitlement in local and broker reports", () => {
	const priorityEntitlement = { available: false, reason: "usage credits are disabled" };
	for (const decoded of decodedReports({ ...reportWithNotes(), priorityEntitlement })) {
		expect(decoded?.priorityEntitlement).toEqual(priorityEntitlement);
	}
});
