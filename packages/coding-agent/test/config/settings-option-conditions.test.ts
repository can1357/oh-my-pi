import { describe, expect, it } from "bun:test";
import {
	editedValues,
	getSettingDef,
	type MultiSelectSettingDef,
	offeredOptions,
	type SettingsDisplayEntry,
} from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { COMPACTION_METHOD_CHOICES } from "@oh-my-pi/pi-coding-agent/session/compaction/registry";

/** The idle compaction order picker, with Spotlight on or off. */
function idleOrder(spotlight: boolean): MultiSelectSettingDef {
	const entry: SettingsDisplayEntry = {
		path: "compaction.idleMethodOrder",
		type: "array",
		defaultValue: ["spotlight", "shake"],
		ui: {
			tab: "context",
			group: "Compaction",
			label: "Idle Compaction Method Order",
			description: "",
			options: COMPACTION_METHOD_CHOICES,
			ordered: true,
		},
		optionCondition: name => name !== "spotlightEnabled" || spotlight,
	};
	const def = getSettingDef([entry], entry.path);
	if (def?.type !== "multiselect") throw new Error("expected a multi-select");
	return def;
}

describe("multi-select option conditions", () => {
	it("leaves Spotlight out of the compaction order while it is off", () => {
		expect(offeredOptions(idleOrder(false)).map(option => option.value)).not.toContain("spotlight");
		expect(offeredOptions(idleOrder(true)).map(option => option.value)).toContain("spotlight");
	});

	it("keeps a hidden configured choice at its position when the shown order is edited", () => {
		// The panel shows [Shake]; the user adds Smolscan.
		expect(editedValues(idleOrder(false), ["spotlight", "shake"], ["shake", "smolscan"])).toEqual([
			"spotlight",
			"shake",
			"smolscan",
		]);
		// A shown choice the user removed stays removed, and an unknown value drops.
		expect(editedValues(idleOrder(false), ["shake", "spotlight", "bogus"], ["smolscan"])).toEqual([
			"smolscan",
			"spotlight",
		]);
	});

	it("drops Spotlight when the user removes it while it shows", () => {
		expect(editedValues(idleOrder(true), ["spotlight", "shake"], ["shake"])).toEqual(["shake"]);
	});
});
