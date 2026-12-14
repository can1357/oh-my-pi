import { describe, expect, test } from "bun:test";
import { editDescription } from "@oh-my-pi/pi-natives";
import { resolveEditToolDescription } from "@oh-my-pi/pi-coding-agent/edit";

describe("resolveEditToolDescription", () => {
	test("renders the compact prompt for models whose catalog policy selects it", () => {
		const compact = resolveEditToolDescription("hashline", { editPromptVariant: "compact" });
		expect(compact).not.toContain("<anti-patterns>");
		// Density changes, language does not: every PUT/CUT/REM/MV op stays
		// expressible in the compact rendering.
		expect(compact).toContain("PUT N.=M:");
		expect(compact).toContain("CUT N.=M");
		expect(compact).toContain("`REM`");
		expect(compact).toContain("MV DEST");
	});

	test("keeps the native full example for freeform tools after rendering a JSON example", () => {
		const full = resolveEditToolDescription("hashline", undefined);
		expect(full).toBe(editDescription("hashline").trimEnd());
		const json = resolveEditToolDescription("hashline", { editPromptVariant: "full" });
		expect(json).not.toContain("*** Begin Patch");
		expect(json).not.toContain("*** End Patch");
		expect(resolveEditToolDescription("hashline", { applyPatchToolType: "freeform" })).toBe(full);
	});

	test("falls back to the full prompt for modes without a compact variant", () => {
		const fallback = resolveEditToolDescription("replace", { editPromptVariant: "compact" });
		const full = resolveEditToolDescription("replace", undefined);
		expect(fallback).toBe(full);
	});
});
