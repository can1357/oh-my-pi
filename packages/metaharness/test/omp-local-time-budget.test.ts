import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { runOmpLocal } from "./omp-local-python";

/**
 * Exercises the `Trial._run_agent_phase` wrapper in agent/omp_local.py: the
 * instruction gains the enforced wall-clock limit exactly when Harbor enforces
 * a timeout other than the one the task (or step) declares.
 */

const DRIVER = String.raw`
import asyncio
from types import SimpleNamespace as NS

Trial = sys.modules["harbor.trial.trial"].Trial
out = []
for case in payload:
    trial = Trial()
    trial.task = NS(config=NS(agent=NS(timeout_sec=case["declared"])))
    step = None if case["step"] is None else NS(agent=NS(timeout_sec=case["step"]))
    asyncio.run(Trial._run_agent_phase(
        trial, target=None, instruction=case["instruction"], timeout_sec=case["enforced"], user=None, step_cfg=step,
    ))
    out.append(trial.phase["instruction"])
print(json.dumps(out))
`;

const TEMPLATE = await Bun.file(path.resolve(import.meta.dir, "../agent/time-budget-note.md")).text();
const INSTRUCTION = "Fit the model. You have 28800 seconds to complete this task.\n";
const noted = (seconds: number) => `${INSTRUCTION}\n\n${TEMPLATE.trim().replace("{seconds}", String(seconds))}`;

/** `[task timeout, step timeout, enforced timeout, expected instruction]` */
type Case = [declared: number | null, step: number | null, enforced: number | null, expected: string];

const CASES: Case[] = [
	// --agent-timeout-multiplier 0.25 on an 8 h task.
	[28800, null, 7200, noted(7200)],
	[28800, null, 7200.4, noted(7200)],
	[900, null, 57600, noted(57600)],
	// Default runs: the enforced limit is the declared one.
	[28800, null, 28800, INSTRUCTION],
	[900, null, 900.0, INSTRUCTION],
	// No limit enforced.
	[null, null, null, INSTRUCTION],
	// An override on a task that declares no limit.
	[null, null, 600, noted(600)],
	// Multi-step: the step's own timeout is the declared one.
	[1800, 600, 600, INSTRUCTION],
	[1800, 600, 300, noted(300)],
	[1800, null, 1800, INSTRUCTION],
];

describe("OmpLocal time budget note", () => {
	it("states the enforced limit only when it differs from the task's declared timeout", async () => {
		const payload = CASES.map(([declared, step, enforced]) => ({
			instruction: INSTRUCTION,
			declared,
			step,
			enforced,
		}));
		const actual = (await runOmpLocal(DRIVER, payload)) as string[];
		expect(
			CASES.map(([declared, step, enforced], i) => ({ declared, step, enforced, instruction: actual[i] })),
		).toEqual(CASES.map(([declared, step, enforced, instruction]) => ({ declared, step, enforced, instruction })));
	});
});
