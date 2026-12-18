import { expect, it } from "bun:test";
import { loadPrelude, preludeHelper } from "../helpers/prelude-sandbox";

type Helper = (...args: unknown[]) => Promise<unknown>;

/**
 * Regression for #16446: `workpool()` and `judgeBatch()` spread the caller's options AFTER their own
 * `op: "create"`, so a caller-supplied `op` ran against a live pool/batch instead of creating one.
 * The real prelude runs with only the host bridge stubbed; like the host, only `op: "create"` creates.
 */
it.each([
	{
		helper: "workpool",
		bridge: "__workpool__",
		created: (args: Record<string, unknown>) => ({ name: args.name, agent: "worker", limit: 2 }),
		call: (fn: Helper) => fn("worker", { op: "close", name: "live-pool" }),
		expected: { name: "live-pool" },
	},
	{
		helper: "judgeBatch",
		bridge: "__judge_batch__",
		created: () => ({ id: "batch-1", total: 1, intent: "Judging" }),
		call: (fn: Helper) => fn({ first: { ok: true } }, { q1: { instructions: "check" } }, { op: "close" }),
		expected: { id: "batch-1" },
	},
])(
	"$helper() creates even when the caller passes an op in the options",
	async ({ helper, bridge, created, call, expected }) => {
		const calls: { name: string; op: unknown }[] = [];
		const sandbox = loadPrelude(async (name, args) => {
			calls.push({ name, op: args.op });
			if (args.op === "create") return created(args);
			throw new Error("op addresses an existing pool/batch");
		});
		expect(await call(preludeHelper<Helper>(sandbox, helper))).toMatchObject(expected);
		expect(calls).toEqual([{ name: bridge, op: "create" }]);
	},
);
