/**
 * Real Lean run: downloads the pinned toolchain (about 660 MB) and checks proofs in the host sandbox.
 * Opt in with OMP_LEAN4_E2E=1; OMP_LEAN4_E2E_CACHE keeps the toolchain between runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkLeanProof } from "../src/lean-proof";
import { ensureLeanToolchain } from "../src/lean-toolchain";

const enabled = Bun.env.OMP_LEAN4_E2E === "1";
const ownedRoot = enabled && !Bun.env.OMP_LEAN4_E2E_CACHE;
let root: string;
let toolchain: string;

describe.skipIf(!enabled)("Lean proof check end to end", () => {
	beforeAll(async () => {
		root = Bun.env.OMP_LEAN4_E2E_CACHE ?? fs.mkdtempSync(path.join(os.tmpdir(), "lean-e2e-"));
		toolchain = await ensureLeanToolchain({ root });
	}, 1_800_000);

	afterAll(() => {
		if (ownedRoot) fs.rmSync(root, { recursive: true, force: true });
	});

	it("accepts a real proof of the parent's statement", async () => {
		await checkLeanProof(
			{ statement: "∀ xs ys : List Nat, (xs ++ ys).length = xs.length + ys.length", proof: "by intro xs ys; simp" },
			undefined,
			{ toolchain },
		);
	}, 120_000);

	it("accepts the standard classical axioms", async () => {
		await checkLeanProof({ statement: "∀ p : Prop, p ∨ ¬p", proof: "fun p => Classical.em p" }, undefined, {
			toolchain,
		});
	}, 120_000);

	it("rejects a proof of a different proposition than the parent's", async () => {
		await expect(
			checkLeanProof({ statement: "∀ n : Nat, n + 1 = n", proof: "by intro n; omega" }, undefined, { toolchain }),
		).rejects.toThrow(/Lean proof rejected/);
	}, 120_000);

	it("rejects a proof attempt of False", async () => {
		await expect(
			checkLeanProof({ statement: "False", proof: "by exact absurd trivial (by decide)" }, undefined, { toolchain }),
		).rejects.toThrow(/Lean proof rejected/);
	}, 120_000);

	// Lean reads these as a numeral followed by `set_option`, and with the kernel check off it reports no axioms.
	it.each(["0x1", "0b1", "0o1"])(
		"rejects a proof of False that disables the kernel check behind %s",
		async numeral => {
			const proof = `by iterate ${numeral}set_option debug.skipKernelTC true in decide +kernel`;
			await expect(checkLeanProof({ statement: "False", proof }, undefined, { toolchain })).rejects.toThrow(
				/Lean proof rejected/,
			);
		},
		120_000,
	);
});
