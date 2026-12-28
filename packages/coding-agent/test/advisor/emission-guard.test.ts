import { describe, expect, it } from "bun:test";
import {
	AdvisorEmissionGuard,
	type AdvisorSuppressionReason,
	normalizeAdvisorNote,
} from "../../src/advisor/emission-guard";

type GuardOptions = { capacity?: number; budgetPerUpdate?: number } | undefined;
type Expectation = true | AdvisorSuppressionReason | { displacedKey: string };
/** `[note, rank, expected, pending?]` admits a note; the rest drive the guard between admissions. */
type Step =
	| [note: string, rank: number, expected: Expectation, pending?: boolean]
	| "next-update"
	| "reset"
	| { route: string }
	| { escalate: string; rank: number };

function play(options: GuardOptions, steps: Step[]) {
	const guard = new AdvisorEmissionGuard(options);
	steps.forEach((step, i) => {
		if (step === "next-update") return guard.beginUpdate();
		if (step === "reset") return guard.reset();
		if ("route" in step) return guard.markRouted(step.route);
		if ("escalate" in step) return guard.escalatePending(step.escalate, step.rank);
		const [note, rank, expected, pending = false] = step;
		const decision = guard.admit(note, { rank, pending });
		const want =
			expected === true
				? { accepted: true }
				: typeof expected === "string"
					? { accepted: false, reason: expected }
					: { accepted: true, ...expected };
		expect({ step: i, decision }).toEqual({ step: i, decision: want });
	});
}

describe("normalizeAdvisorNote", () => {
	it.each([
		["Stop.", "stop"],
		["  STOP!  ", "stop"],
		["*Stop*", "stop"],
		["No issue; continue.", "no issue continue"],
		["Refactor `auth-flow.ts`: drop legacy branch.", "refactor auth flow ts drop legacy branch"],
		["   ", ""],
		["...", ""],
	])("normalizes %j to %j", (note, key) => {
		expect(normalizeAdvisorNote(note)).toBe(key);
	});
});

describe("AdvisorEmissionGuard", () => {
	const retry = "Concrete: read race in #handleRetry.";
	const migration = "The migration drops the users table without a backup.";

	it.each<[string, GuardOptions, Step[]]>([
		[
			// #3520: content-free filler is suppressed regardless of severity.
			"drops content-free filler",
			undefined,
			["Stop.", "Done.", "No issue; continue.", "LGTM", "No further watcher input needed."].map(
				note => [note, 1, "noise"] as Step,
			),
		],
		[
			"dedupes by normalized text across the session",
			undefined,
			[
				["Move retries into the queue, not the request path.", 1, true],
				"next-update",
				["move retries into the queue, not the request path", 1, "duplicate"],
				["Move retries into the queue, not the request path!", 1, "duplicate"],
			],
		],
		[
			"limits each update to four non-blockers by default",
			undefined,
			[
				...[1, 2, 3, 4].map(i => [`Distinct concern ${i}.`, 2, true] as Step),
				["Distinct concern 5.", 2, "rate-limit"],
				"next-update",
				["Distinct concern 5.", 2, true],
			],
		],
		[
			"spends no budget on noise, duplicates, or empty notes",
			{ budgetPerUpdate: 1 },
			[
				["Stop.", 2, "noise"],
				["", 1, "empty"],
				["   ", 1, "empty"],
				[retry, 2, true],
				["Second concern: wrong env var name.", 2, "rate-limit"],
				"next-update",
				[retry, 2, "duplicate"],
				["New concern: cache eviction never fires.", 2, true],
			],
		],
		[
			"lets any number of blockers through while non-blockers share the budget",
			{ budgetPerUpdate: 1 },
			[
				["Concern: only one of three reads done.", 2, true],
				["Blocker: the run stopped before the third read.", 3, true],
				["Blocker: the diff was never exercised end to end.", 3, true],
				["Nit: consider a shorter loop.", 1, "rate-limit"],
				["Blocker: the run stopped before the third read.", 3, "duplicate"],
			],
		],
		[
			"lets a higher-severity note displace a still-pending nit and names it",
			{ budgetPerUpdate: 1 },
			[
				["Nit: rename the helper for clarity.", 1, true, true],
				[
					"Concern: the helper drops the lock early.",
					2,
					{ displacedKey: "nit rename the helper for clarity" },
					true,
				],
				["Nit: also fix the comment.", 1, "rate-limit", true],
				["Concern: second concern.", 2, "rate-limit", true],
			],
		],
		[
			"never displaces a routed note — delivery cannot be retracted",
			{ budgetPerUpdate: 1 },
			[
				["Nit: rename the helper.", 1, true],
				["Concern: the helper drops the lock early.", 2, "rate-limit"],
			],
		],
		[
			"stops displacing a pending note once markRouted reports it delivered",
			{ budgetPerUpdate: 1 },
			[
				["Nit: rename the helper.", 1, true, true],
				{ route: "Nit: rename the helper." },
				["Concern: the helper drops the lock early.", 2, "rate-limit", true],
			],
		],
		[
			"admits a same-text blocker escalation of a routed note without reopening budget",
			{ budgetPerUpdate: 1 },
			[
				[migration, 1, true],
				["THE MIGRATION DROPS THE USERS TABLE WITHOUT A BACKUP!", 3, true],
				[migration, 2, "duplicate"],
				[migration, 1, "duplicate"],
			],
		],
		[
			"releases the budget slot when a still-pending note escalates to blocker",
			{ budgetPerUpdate: 1 },
			[
				[migration, 2, true, true],
				[migration, 3, true],
				["Concern: the rollback path is untested.", 2, true, true],
			],
		],
		[
			"tracks in-place pending escalation so eviction compares the real rank",
			{ budgetPerUpdate: 1 },
			[
				["Issue A.", 1, true, true],
				{ escalate: "Issue A.", rank: 2 },
				["Issue B.", 2, "rate-limit", true],
				["Issue A.", 2, "duplicate", true],
				["Issue A.", 3, true],
			],
		],
		[
			"charges one slot for a same-update severity re-raise of a routed note",
			{ budgetPerUpdate: 2 },
			[
				["The helper drops the lock early.", 1, true],
				["The helper drops the lock early.", 2, true],
				["Distinct nit: naming.", 1, true],
				["Distinct nit: formatting.", 1, "rate-limit"],
			],
		],
		[
			"reset clears dedupe and the per-update gate for a re-primed advisor",
			{ budgetPerUpdate: 1 },
			[
				["Race in #handleRetry.", 2, true],
				["Race in #handleRetry.", 2, "duplicate"],
				"reset",
				["Race in #handleRetry.", 2, true],
			],
		],
		[
			"evicts the oldest dedupe entries past capacity",
			{ capacity: 3 },
			[
				["first", 1, true],
				"next-update",
				["second", 1, true],
				"next-update",
				["third", 1, true],
				"next-update",
				["first", 1, "duplicate"],
				"next-update",
				["fourth", 1, true],
				"next-update",
				["first", 1, true],
			],
		],
		[
			// escalatePending shares admit's FIFO-bounded recording, so a re-tracked key stays evictable.
			"keeps dedupe history bounded when a pending escalation re-tracks an evicted key",
			{ capacity: 1 },
			[
				["Issue A.", 1, true, true],
				"next-update",
				["Issue B.", 1, true, true],
				{ escalate: "Issue A.", rank: 2 },
				"next-update",
				["Issue C.", 1, true, true],
				"next-update",
				["Issue A.", 2, true, true],
			],
		],
	])("%s", (_label, options, steps) => play(options, steps));

	it("end-to-end: the reporter's 309-call spam log yields a single unique note", () => {
		const guard = new AdvisorEmissionGuard();
		const stream: string[] = [
			...Array(114).fill("Stop."),
			...Array(52).fill("No issue; continue."),
			...Array(41).fill("Done."),
			...Array(102).fill("Concrete-but-repeated nit: x"),
		];
		const accepted: string[] = [];
		const perCycle = Math.ceil(stream.length / 50);
		stream.forEach((note, i) => {
			if (i % perCycle === 0) guard.beginUpdate();
			if (guard.admit(note, { rank: 1, pending: false }).accepted) accepted.push(note);
		});
		expect(accepted).toEqual(["Concrete-but-repeated nit: x"]);
	});
});
