/**
 * `composer/status-line` corpus: the standalone status bar in every preset
 * (default, minimal, compact, full, custom, no hooks, transparent) through
 * composer placements, extension statuses and live modes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRoot, jsx, setNativeRenderingForTest, signal } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { loadThemeJsonSync, loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SymbolPreset } from "@oh-my-pi/pi-tui/theme/schema";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { getSegmentGalleryEntries } from "../../../src/cli/gallery-fixtures/segments";
import type { StatusLineSegmentId } from "../../../src/config/status-line-schema";
import { BRAND_FADE_MS, type StatusFacts, type StatusPlacement } from "../../../src/ui/status/facts";
import { createStatusLine, StatusLine, statusSegs } from "../../../src/ui/status/status-line";
import "../../../src/ui/styles/status";
import { ensureTheme } from "../../../src/ui/theme/service";
import { readRgba } from "../../../src/utils/image-resize";
import type { StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import { stagedSuite } from "./corpus-suite";
import { corpusStatusFacts } from "./fixture";

const HOOK_A = "hook \x1b[31mred\x1b[0m\twith tab and a long long long long long long text";
const HOOK_B = "second 日本語";

describe("status segment gallery", () => {
	let restoreTheme: () => void;
	beforeEach(() => {
		const theme = currentTheme();
		restoreTheme = () => setCurrentTheme(theme);
		ensureTheme();
	});
	afterEach(() => restoreTheme());

	async function rows(id: StatusLineSegmentId, variant: number, preset: SymbolPreset): Promise<string[]> {
		setCurrentTheme(loadThemeSync("dark", { symbolPreset: preset }));
		const entry = getSegmentGalleryEntries().find(entry => entry.id === id);
		const sample = entry?.variants[variant];
		if (!sample) throw new Error(`Missing ${id} sample ${variant}`);
		return (await sample.render(100, false)).map(row => Bun.stripANSI(row).trim());
	}

	test.each(["nerd", "unicode", "ascii"] as const)(
		"draws cost and rewind indicators with the %s preset",
		async preset => {
			const { symbols } = loadThemeSync("dark", { symbolPreset: preset });
			const advisor = symbols.icon("advisor");
			const advisorCost = preset === "ascii" ? `0.08 ${advisor}` : `${advisor} 0.08`;
			const subscription = symbols.icon("subscription");
			const subscriptionUnit = preset === "nerd" ? `${subscription} ` : "S";
			expect(await rows("cost", 0, preset)).toEqual([`$0.42 ★ 2 + ${advisorCost}`]);
			expect(await rows("cost", 1, preset)).toEqual([subscription]);
			expect(await rows("cost", 2, preset)).toEqual([`${subscriptionUnit}0.38 (+1.27)`]);
			expect(await rows("tree", 0, preset)).toEqual([`${symbols.icon("worktree")} 3 ahead /tree`]);
		},
	);

	test("shows the selected child repository beside the workspace path", async () => {
		const { symbols } = loadThemeSync("dark", { symbolPreset: "nerd" });
		expect(await rows("path", 0, "nerd")).toEqual([`${symbols.icon("folder")} /workspace/oh-my-pi ↳ oh-my-pi`]);
	});

	test("shows extension statuses only in the isolated segment", async () => {
		const { symbols } = loadThemeSync("dark", { symbolPreset: "nerd" });
		expect(await rows("status", 0, "nerd")).toEqual([`Indexer ready${symbols.symbol("sep.dot")}Tests passing`]);
	});
});

describe("working spinner beside the elapsed time", () => {
	async function workingBar(
		env: Record<string, string | undefined>,
		theme = loadThemeSync("dark", { symbolPreset: "unicode" }),
		brandEdgeAt?: number,
	) {
		const { driver } = await startProcessDriver({ env }, "\x1b[6;34;16t");
		const paint = staticEnvironment(theme, {
			images: driverImages(driver.images, () => driver.capabilities),
			spinnerInterval: 80,
		});
		return createRoot(dispose => {
			const { preview } = createStatusLine({
				settings: () => ({ preset: "custom", leftSegments: ["pi"], rightSegments: [], sessionAccent: false }),
				facts: () => ({ ...corpusStatusFacts(), turnStartedAt: 4000, profile: "work", brandEdgeAt }),
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			return {
				frames: theme.symbols.activityFrames,
				frame(index: number) {
					paint.setNow(16000 + index * 80);
					const { rows } = paintNode(paint, bar, 40);
					const { uploads, commands } = driver.images.takeSequences("main", rows);
					return { text: Bun.stripANSI(rows[0]!).trim(), sent: uploads + commands };
				},
				async stop() {
					dispose();
					await driver.stop();
				},
			};
		});
	}

	async function decodeSheet(sent: string) {
		const png = /\x1b_Ga=t,[^;]*;([^\x1b]+)/.exec(sent)![1]!;
		const sheet = await readRgba(new Bun.Image(Buffer.from(png, "base64")));
		if (!sheet) throw new Error("Could not decode the spinner");
		return sheet;
	}

	test("Ghostty moves the original three-row sweep down without stretching or reuploading it", async () => {
		const bar = await workingBar({ TERM_PROGRAM: "ghostty" });
		try {
			const first = bar.frame(0);
			expect(first.text).toStartWith(KITTY_PLACEHOLDER);
			expect(first.text).toEndWith("-work 12s");
			const sheet = await decodeSheet(first.sent);
			expect(sheet.width).toBe(16);
			expect(sheet.height).toBe(34 * bar.frames.length);
			// At 16×34 Ghostty draws 4×4 dots every 8 px. The sweep should have 7 px of padding on both sides.
			const alpha = sheet.pixels.filter((_, i) => i % 4 === 3);
			for (const [i, glyph] of bar.frames.entries()) {
				const expected = new Uint8Array(34 * 16);
				let bit = 1;
				for (const x of [2, 10]) {
					for (const y of [7, 15, 23]) {
						if (glyph.charCodeAt(0) & bit) {
							for (let row = y; row < y + 4; row++) expected.fill(255, row * 16 + x, row * 16 + x + 4);
						}
						bit <<= 1;
					}
				}
				expect(alpha.subarray(i * expected.length, (i + 1) * expected.length)).toEqual(expected);
			}
			const next = bar.frame(1);
			expect(next.text).not.toBe(first.text);
			expect(next.sent).toBe("");
		} finally {
			await bar.stop();
		}
	});

	test("the working spinner stays centered and reuses one sheet through the brand fade", async () => {
		const bar = await workingBar({ TERM_PROGRAM: "ghostty" }, undefined, 16000);
		try {
			for (let i = 0; i <= Math.ceil(BRAND_FADE_MS / 80); i++) {
				const { text, sent } = bar.frame(i);
				expect(text).toStartWith(KITTY_PLACEHOLDER);
				if (i === 0) expect(sent).toContain("\x1b_Ga=t,");
				else expect(sent).toBe("");
			}
		} finally {
			await bar.stop();
		}
	});

	test("a custom sweep on the bottom two rows moves up as a unit, retaining blank frames and the theme tint", async () => {
		const dark = loadThemeJsonSync("dark");
		const theme = createTheme({
			...dark,
			colors: { ...dark.colors, accent: "#abc" },
			symbols: { spinnerFrames: { activity: ["⠄", "⢀", "⠀", "⡀"] } },
		});
		const bar = await workingBar({ TERM_PROGRAM: "ghostty" }, theme);
		try {
			const { pixels } = await decodeSheet(bar.frame(0).sent);
			// The two rows span 12 px, leaving 11 px on each side. Each frame keeps its own side and height.
			const expected = new Uint8Array(4 * 16 * 34 * 4);
			for (const [frame, x, y] of [
				[0, 2, 11],
				[1, 10, 19],
				[3, 2, 19],
			] as const) {
				for (let row = y; row < y + 4; row++) {
					for (let col = x; col < x + 4; col++) {
						expected.set([170, 187, 204, 255], ((frame * 34 + row) * 16 + col) * 4);
					}
				}
			}
			expect(pixels).toEqual(expected);
		} finally {
			await bar.stop();
		}
	});

	test.each([
		{ KITTY_WINDOW_ID: "1" },
		{ TERM_PROGRAM: "ghostty", PI_NO_KITTY_PLACEHOLDERS: "1" },
		{ TERM_PROGRAM: "ghostty", PI_FORCE_IMAGE_PROTOCOL: "off" },
		{ TERM_PROGRAM: "ghostty", TMUX: "1", PI_FORCE_IMAGE_PROTOCOL: "kitty" },
	])("keeps every text frame and sends no graphics with %j", async env => {
		const bar = await workingBar(env);
		try {
			for (const [i, glyph] of bar.frames.entries()) {
				expect(bar.frame(i)).toEqual({ text: `${glyph}-work 12s`, sent: "" });
			}
		} finally {
			await bar.stop();
		}
	});
});

test("compact automatic thinking distinguishes pending, low and high in the model prefix", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const { symbols } = env.theme();
	const auto = symbols.symbol("thinking.autoPending");
	const settings: StatusLineSettings = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: [],
		compactThinkingLevel: true,
	};
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({ ...corpusStatusFacts(), autoThinking: true });
			const { preview } = createStatusLine({
				settings: () => settings,
				facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			for (const level of [undefined, "low", "high"]) {
				facts.set({ ...facts(), autoResolvedLevel: level });
				const effort = level ? ` ${symbols.symbol(`thinking.${level}`).split(" ")[0]}` : "";
				expect(Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "").trim()).toBe(`${auto}${effort} Opus`);
			}
		} finally {
			dispose();
		}
	});
});

test.each(["high", "persistent"])("compact pinned %s keeps its icon separated from the model name", level => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const { symbols } = env.theme();
	const settings: StatusLineSettings = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: [],
		compactThinkingLevel: true,
	};
	createRoot(dispose => {
		try {
			const { preview } = createStatusLine({
				settings: () => settings,
				facts: () => ({ ...corpusStatusFacts(), thinkingLevel: level }),
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const effort = symbols.symbol(`thinking.${level}`).split(" ")[0];
			expect(Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "").trim()).toBe(`${effort} Opus`);
		} finally {
			dispose();
		}
	});
});

test("a queued compaction marks its target on the context gauge, dotting the share it cuts, else the context segment", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const shrink = env.theme().symbols.symbol("context.shrink");
	const base: StatusFacts = {
		...corpusStatusFacts(),
		autoCompact: false,
		context: { tokens: 150_000, window: 200_000, percent: 75 },
	};
	createRoot(dispose => {
		try {
			const facts = signal(base);
			const queue = (pendingCompaction?: StatusFacts["pendingCompaction"]) =>
				facts.set({ ...base, pendingCompaction });
			const settings = signal<StatusLineSettings>({
				preset: "custom",
				leftSegments: ["model"],
				rightSegments: ["context_pct"],
				contextLine: "embedded",
			});
			const { preview } = createStatusLine({
				settings,
				facts,
				placement: () => ({ bar: "none", gap: false, autocomplete: false }),
			});
			const band = preview("top-band");
			const gauge = () => Bun.stripANSI(paintNode(env, band, 60).rows[0] ?? "");

			// 150k of 200k used, the target 50k: the mark a quarter in, the used half past it dotted.
			queue({ method: "spotlight", reason: "idle-timeout", targetTokens: 50_000 });
			expect(gauge()).toMatch(new RegExp(`─{9}${shrink}┄{18}75%─+200K`));
			// No target (a summary): the mark ends the fill.
			queue({ method: "remote" });
			expect(gauge()).toMatch(new RegExp(`─{27}${shrink}75%─+200K`));
			// Already under its target: marked there, nothing dotted.
			queue({ method: "shake", targetTokens: 200_000 });
			expect(gauge()).toMatch(new RegExp(`─{28}75%─+${shrink}200K`));
			queue(undefined);
			expect(gauge()).not.toContain(shrink);

			// Without the gauge carrying the context, its segment takes the mark.
			settings.set({ ...settings(), contextLine: "percentage" });
			queue({ method: "spotlight", targetTokens: 50_000 });
			expect(gauge()).toMatch(new RegExp(`75\\.0%/200K ${shrink}`));
		} finally {
			dispose();
		}
	});
});

test("the draft's mode takes the brand's place, or leads a bar without one; natively the brand stays", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const { symbols } = env.theme();
	const brand = symbols.icon("omp");
	const facts: StatusFacts = { ...corpusStatusFacts(), draft: { kind: "btw" } };
	const keys = (leftSegments: StatusLineSegmentId[]) =>
		statusSegs({ preset: "custom", leftSegments, rightSegments: [] }, facts).map(seg => seg.key);
	expect(keys(["model", "pi"])).toEqual(["model", "pi"]);
	expect(keys(["model", "path"])).toEqual(["draft", "model", "path"]);

	createRoot(dispose => {
		try {
			const shown = signal(facts);
			const line = (leftSegments: StatusLineSegmentId[]) => {
				const { preview } = createStatusLine({
					settings: () => ({ preset: "custom", leftSegments, rightSegments: [] }),
					facts: shown,
					placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				});
				const bar = preview(undefined);
				return () => paintNode(env, bar, 60).rows[0] ?? "";
			};
			const raw = line(["pi", "model"]);
			const row = () => Bun.stripANSI(raw());
			const unbranded = line(["model"]);
			expect(row()).toMatch(/^ ?btw\W+Opus/);
			expect(Bun.stripANSI(unbranded())).toMatch(/^ ?btw\W+Opus/);
			shown.set({ ...facts, draft: { kind: "tangent", id: "a1b2" } });
			expect(row()).toMatch(/^ ?⑂ a1b2\W+Opus/);
			shown.set({ ...facts, draft: undefined });
			expect(row().trimStart().startsWith(brand)).toBe(true);
			expect(Bun.stripANSI(unbranded())).toMatch(/^\W*Opus/);

			// Shells show their language's icon; a run kept from the model (`!!`, `$$`) is dimmed.
			const dimmed = (glyph: string) => raw().includes(`\x1b[2m${glyph}`);
			shown.set({ ...facts, draft: { kind: "python" } });
			expect(row().trimStart().startsWith(symbols.langIcon("python"))).toBe(true);
			expect(dimmed(symbols.langIcon("python"))).toBe(false);
			shown.set({ ...facts, draft: { kind: "bash", excluded: true } });
			expect(row().trimStart().startsWith(symbols.langIcon("bash"))).toBe(true);
			expect(dimmed(symbols.langIcon("bash"))).toBe(true);

			// Tern buds the composer's mode chip instead: its brand stays.
			setNativeRenderingForTest(true);
			try {
				expect(
					Bun.stripANSI(line(["pi", "model"])())
						.trimStart()
						.startsWith(brand),
				).toBe(true);
				expect(keys(["model", "path"])).toEqual(["model", "path"]);
			} finally {
				setNativeRenderingForTest(false);
			}
		} finally {
			dispose();
		}
	});
});

test("the brand hides the profile when its segment opts out", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const facts = { ...corpusStatusFacts(), profile: "work" };
	const base: StatusLineSettings = { preset: "custom", leftSegments: ["pi"], rightSegments: [] };
	createRoot(dispose => {
		try {
			const settings = signal(base);
			const { preview } = createStatusLine({
				settings,
				facts: () => facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const brand = env.theme().symbols.icon("omp");
			expect(paintNode(env, bar, 40).rows.map(row => Bun.stripANSI(row).trim())).toEqual([`${brand}-work`]);
			settings.set({ ...base, segmentOptions: { pi: { showProfile: false } } });
			expect(paintNode(env, bar, 40).rows.map(row => Bun.stripANSI(row).trim())).toEqual([brand]);
		} finally {
			dispose();
		}
	});
});

stagedSuite("composer/status-line", corpusCase => {
	const inputs = corpusCase.inputs as { settings: StatusLineSettings };
	const facts = signal(corpusStatusFacts());
	const placement = signal<StatusPlacement>({ bar: "none", gap: false, autocomplete: false });
	const update = (patch: Partial<StatusFacts>) => facts.set({ ...facts(), ...patch });
	const place = (patch: Partial<StatusPlacement>) => placement.set({ ...placement(), ...patch });
	const steps: Record<string, () => void> = {
		"full bar": () => place({ bar: "full", gap: false }),
		"hook a": () => update({ hooks: [HOOK_A] }),
		"hook b": () => update({ hooks: [HOOK_A, HOOK_B] }),
		"top-rule chip, left bar, gap": () => place({ bar: "left", gap: true }),
		"plan mode": () => update({ plan: true }),
		"autocomplete active": () => place({ autocomplete: true }),
		"autocomplete inactive": () => place({ autocomplete: false }),
		"subagents running": () => update({ subagents: 2 }),
		recording: () => update({ recording: true }),
		"autocompact off": () => update({ autoCompact: false }),
		"clear hooks": () => update({ hooks: [] }),
		"top-border attachment, no bar": () => place({ bar: "none", gap: false }),
	};
	return {
		tree: jsx(StatusLine, { settings: () => inputs.settings, facts, placement }),
		step(label) {
			const step = steps[label];
			if (!step) throw new Error(`status-line: unknown stage ${label}`);
			step();
		},
	};
});
