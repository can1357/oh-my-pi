/**
 * `composer/welcome` corpus: the welcome card across tip rolls, version
 * changes, self-update activity and the intro lifecycle (terminal clock).
 */
import { describe, expect, it } from "bun:test";
import { createRoot, jsx, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/welcome";
import { BRAND_MARK_WIDTH, BRAND_WORDMARK, brandMarkLines } from "../../../src/ui/welcome/logo";
import { welcomeTip } from "../../../src/ui/welcome/tips";
import { type VersionUpdate, Welcome, WelcomeModel } from "../../../src/ui/welcome/welcome";
import { stagedSuite } from "../status/corpus-suite";

interface WelcomeInputs {
	readonly version: string;
	/** `{ nagRoll, tipRoll }`, or one roll for both. */
	readonly random: number | { readonly nagRoll: number; readonly tipRoll: number };
	readonly updates?: readonly [string, VersionUpdate | null][];
}

const env = staticEnvironment(loadThemeSync("dark"), { now: CORPUS_NOW });

function withWelcome<T>(run: (root: UiNode) => T): T {
	return createRoot(dispose => {
		try {
			const model = new WelcomeModel("1.0.0");
			const root = resolveChildren(
				jsx(Welcome, {
					version: model.version,
					update: model.update,
					tip: () => undefined,
					keys: () => ({ preset: "unicode", platform: "darwin" }),
					introStart: model.introStart,
				}),
			)()[0];
			if (!root) throw new Error("welcome did not mount");
			return run(root);
		} finally {
			dispose();
		}
	});
}

function byRole(node: UiNode, role: string): UiNode | undefined {
	if ((node.props() as { role?: string }).role === role) return node;
	for (const child of node.children()) {
		const match = byRole(child, role);
		if (match) return match;
	}
	return undefined;
}

describe("Pie welcome branding", () => {
	it("uses the Pie mark and wordmark in the native lockup", () => {
		withWelcome(root => {
			expect(byRole(root, "omp.welcome.logo")?.props()).toMatchObject({
				spans: [{ t: "🥧", s: "accent" }],
			});
			expect(byRole(root, "omp.welcome.wordmark")?.props()).toMatchObject({
				spans: [{ t: BRAND_WORDMARK, s: "strong" }],
			});
		});
	});

	it("shows the wordmark and aligned version only while the terminal lockup fits", () => {
		const rows = (width: number) =>
			withWelcome(root => paintNode(env, root, width).rows.map(row => Bun.stripANSI(row)));
		const fits = rows(BRAND_MARK_WIDTH + 12);
		const word = fits.find(row => row.includes(BRAND_WORDMARK));
		const version = fits.find(row => row.includes("v1.0.0"));
		expect(version?.indexOf("v1.0.0")).toBe(word?.indexOf(BRAND_WORDMARK));

		const narrow = rows(BRAND_MARK_WIDTH + 11).join("\n");
		expect(narrow).not.toContain(BRAND_WORDMARK);
		expect(narrow).not.toContain("v1.0.0");
		expect(narrow).toContain("▀");
	});

	it.each(["truecolor", "256", "16"] as const)("renders full-width artwork at %s color depth", depth => {
		const lines = brandMarkLines(depth);
		expect(lines).toHaveLength(9);
		expect(lines.map(line => visibleWidth(line))).toEqual(Array(lines.length).fill(BRAND_MARK_WIDTH));
	});
});

stagedSuite("composer/welcome", (corpusCase, env) => {
	const inputs = corpusCase.inputs as WelcomeInputs;
	const rolls = typeof inputs.random === "number" ? { nagRoll: inputs.random, tipRoll: inputs.random } : inputs.random;
	// Captured on macOS (modifier keycaps) under the unicode symbol preset, classic renderer.
	const tip = welcomeTip({ ...rolls, preset: "unicode", tern: false });
	const model = new WelcomeModel(inputs.version);
	const steps = new Map<string, () => void>([
		["prerelease version", () => model.version.set("14.2.0-beta.1")],
		["t=0", () => model.playIntro(CORPUS_NOW)],
		["settled", () => model.stopIntro()],
	]);
	for (const [label, update] of inputs.updates ?? []) steps.set(label, () => model.update.set(update));
	return {
		tree: jsx(Welcome, {
			version: model.version,
			update: model.update,
			tip: () => tip,
			keys: () => ({ preset: "unicode", platform: "darwin" }),
			introStart: model.introStart,
		}),
		step(label) {
			const frame = /^t=(\d+)$/.exec(label);
			if (frame && label !== "t=0") return env.setNow(CORPUS_NOW + Number(frame[1]));
			const step = steps.get(label);
			if (!step) throw new Error(`welcome: unknown stage ${label}`);
			step();
		},
	};
});
