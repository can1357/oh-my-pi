/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, releasePaintCache, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { CHIP_BAND_ROWS, type ChipCardTerm } from "../src/ui/styles/composer/chips";

const env = staticEnvironment(loadThemeSync("dark"));
const term: ChipCardTerm = { color: "#4488cc", kind: "paste" };

function paintPasteChip(content: string): readonly string[] {
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(
				<row role="omp.composer.chips">
					<card role="omp.composer.chip" head={[{ s: "strong", t: "#1" }]} term={term}>
						<text spans={[{ s: "muted", t: content }]} wrap="none" />
						<text spans={[{ s: "dim", t: "+2 lines" }]} wrap="none" />
					</card>
				</row>,
			)();
			if (!node) throw new Error("chip band did not render a node");
			try {
				return paintNode(env, node, 80, CHIP_BAND_ROWS).rows;
			} finally {
				releasePaintCache(node);
			}
		} finally {
			dispose();
		}
	});
}

describe("composer paste chip", () => {
	// #22037: the native cut counts Indic conjuncts narrower than the JS width, so padding
	// by the JS width went negative and `String.prototype.repeat` killed the process.
	test("paints a preview line whose conjuncts the width engines measure differently", () => {
		const rows = paintPasteChip("Subject: रक्षा!\nsecond line");
		expect(rows).toHaveLength(CHIP_BAND_ROWS);
		expect(Bun.stripANSI(rows[2]!)).toContain("Subject: रक्षा!");
	});
});
