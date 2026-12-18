import { expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import { buildProviderCards } from "../../../../src/ui/overlays/panels/usage-dashboard-model";

const NOW = CORPUS_NOW;

const limit = (
	provider: string,
	windowId: string,
	label: string,
	usedFraction: number,
	status: UsageLimit["status"],
): UsageLimit => ({
	id: `${provider}:${windowId}:${label}`,
	label,
	scope: { provider, windowId },
	window: { id: windowId, label: windowId },
	amount: { usedFraction, unit: "percent" },
	status,
});

const report = (
	provider: string,
	email: string,
	limits: UsageLimit[],
	extra: Partial<UsageReport> = {},
): UsageReport => ({ provider, fetchedAt: NOW - 90_000, limits, metadata: { email }, ...extra });

// A spend cap is no stop while included usage still covers the account, so only the paying account lands on the card.
it("lists on the card only the accounts credits pay for or a cap stops", () => {
	const [card] = buildProviderCards(
		[
			report("openai-codex", "paying@test", [limit("openai-codex", "7d", "7 days", 1, "warning")], {
				credits: {
					balance: "20",
					unit: "credits",
					hasCredits: true,
					includedUsageAllowed: false,
					funding: "credits",
				},
			}),
			report("openai-codex", "covered@test", [limit("openai-codex", "7d", "7 days", 0.4, "ok")], {
				credits: {
					balance: "50",
					unit: "credits",
					hasCredits: true,
					spendCapReached: true,
					includedUsageAllowed: true,
					funding: "included",
				},
			}),
		],
		NOW,
	);
	expect(card?.credits?.map(entry => [entry.account, entry.summary.short])).toEqual([
		["paying@test", "20 credits · paying"],
	]);
});
