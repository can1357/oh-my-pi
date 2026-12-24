import { describe, expect, it } from "bun:test";
import { formatDoses, parseDoses } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/dose";

const PRESETS = { cheese: "L43N1087+1", duo: "L33N12180-1 L46N9231-0.15" };

function doses(text: string): string {
	const parsed = parseDoses(text, PRESETS);
	if ("error" in parsed) throw new Error(parsed.error);
	return formatDoses(parsed.neurons);
}

describe("/dose text format", () => {
	it("reads recipes as people post them", () => {
		expect(doses("L14 N8949 +1, L13 N7956 -1")).toBe("L14N8949+1 L13N7956-1");
		expect(doses("l32n12602+.1,L46N9231-0.15")).toBe("L32N12602+0.1 L46N9231-0.15");
	});

	it("expands and scales presets among written doses", () => {
		expect(doses("Cheese*0.5 L1N2-3 duo*-2")).toBe("L43N1087+0.5 L1N2-3 L33N12180+2 L46N9231+0.3");
	});

	it("names the word it cannot read instead of dosing part of the list", () => {
		for (const [text, word] of [
			["cheese chese", "chese"],
			["L43N1087", "L43N1087"],
			["L43N1087+0.2x", "L43N1087+0.2x"],
			["cheese*", "cheese*"],
			["constructor", "constructor"],
			["L43N1087+0.2 +1", "+1"],
		] as const) {
			const parsed = parseDoses(text, PRESETS);
			expect("error" in parsed && parsed.error).toStartWith(`"${word}" `);
		}
	});
});
