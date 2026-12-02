import { describe, expect, it } from "bun:test";
import { WakeBudget } from "../../src/irc/mesh-link";

const PEER = 101;
const STRANGER = 202;

function exhaust(budget: WakeBudget, pid: number, now: number): void {
	while (budget.spend(pid, now));
}

describe("WakeBudget", () => {
	it("refuses a peer once its budget is spent, until the user types after a message to it", () => {
		const budget = new WakeBudget();
		budget.sent(PEER, 0);
		exhaust(budget, PEER, 1_000);
		expect(budget.spend(PEER, 2_000)).toBe(false);

		budget.attended(3_000);
		expect(budget.spend(PEER, 4_000)).toBe(true);
	});

	it("keeps refusing a peer this instance never messaged, whatever the user types", () => {
		const budget = new WakeBudget();
		budget.sent(PEER, 0);
		exhaust(budget, STRANGER, 1_000);

		budget.attended(2_000);
		expect(budget.spend(STRANGER, 3_000)).toBe(false);
	});

	it("does not reset a peer last messaged before the window", () => {
		const budget = new WakeBudget();
		budget.sent(PEER, 0);
		const late = 11 * 60_000;
		exhaust(budget, PEER, late);

		budget.attended(late + 1_000);
		expect(budget.spend(PEER, late + 2_000)).toBe(false);
	});
});
