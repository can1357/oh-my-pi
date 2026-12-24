/** @jsxImportSource @oh-my-pi/pi-tui */
/** The waiting line as Tern receives it: the pills' drawn icons inside one label with one sweep, and its words. */
import { describe, expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { WorkText } from "../../../src/modes/view-model/overlays/running-subagent-badge";
import { describeAwaitedWork } from "../../../src/modes/view-model/overlays/running-subagent-badge";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ThemeSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { WorkingRow, type WorkingShimmer } from "../../../src/ui/dock";
import { Shell } from "../../../src/ui/shell/shell";
import { nativeShell, type NativeShellOptions } from "../../helpers/native-shell";

/** The label of a run waiting for `agents` and `jobs`, with `more` other jobs running. */
function waiting(agents: number, jobs: number, more = 0, symbols = currentTheme().symbols): WorkText {
	const names = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
	const agentIds = names(agents, "Agent");
	const jobIds = names(jobs, "job");
	const running = [...jobIds, ...names(more, "other")].map(id => ({ id }));
	const text = describeAwaitedWork({ agents: agentIds, jobs: jobIds }, agentIds, { running, recent: [] }, symbols);
	if (!text) throw new Error("waits for nothing");
	return text;
}

interface Drawn {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly Drawn[];
}

const flat = (node: Drawn): Drawn[] => [node, ...(node.c ?? []).flatMap(flat)];

/** What `css` paints each of `flat(root)` in: icons in their `color`, text in its fill if it has one. Both inherit. */
function inks(root: Drawn, css: string): (string | undefined)[] {
	const nodes = flat(root);
	const html = (node: Drawn): string => {
		const look = node.k === "icon" ? "sf-icon" : (node.p?.class ?? "");
		return `<i id="${nodes.indexOf(node)}" class="${look}">${(node.c ?? []).map(html).join("")}</i>`;
	};
	const page = html(root);
	const own = nodes.map(() => new Map<string, string>());
	const rules = css
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "")
		.matchAll(/([^{}]+)\{([^{}]*)\}/g);
	for (const [, selector = "", body = ""] of rules) {
		// `:empty` styles an icon Tern does not know.
		if (selector.includes(":")) continue;
		new HTMLRewriter()
			.on(selector.trim(), {
				element(element) {
					const styles = own[Number(element.getAttribute("id"))];
					for (const line of body.split(";")) {
						const colon = line.indexOf(":");
						if (colon > 0) styles?.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
					}
				},
			})
			.transform(page);
	}
	const paint = (node: Drawn, color?: string, fill?: string): (string | undefined)[] => {
		const styles = own[nodes.indexOf(node)];
		const ownColor = styles?.get("color") ?? color;
		const ownFill = styles?.get("-webkit-text-fill-color") ?? fill;
		const ink = node.k === "icon" ? ownColor : (ownFill ?? ownColor);
		return [ink, ...(node.c ?? []).flatMap(child => paint(child, ownColor, ownFill))];
	};
	return paint(root);
}

/** Mount the row in a Tern peer; `label()` is what it shows, icons as `<name>`. */
async function mounted(text: () => WorkText, shimmer: WorkingShimmer, options: NativeShellOptions) {
	const ui = await nativeShell(new Shell(), options);
	ui.shell.dock
		.slot("status")
		.set(() => (
			<WorkingRow nodeKey="turn" spec={{ label: text, startedAt: Date.now(), shimmer, interruptKey: "escape" }} />
		));
	const row = () => ui.tree(ui.node("row", "turn").id) as Drawn;
	const drawn = () => flat(row()).find(node => String(node.p?.class ?? "").startsWith("omp-working-label"));
	const label = () =>
		flat(drawn() ?? { k: "none" })
			.map(node => (node.k === "icon" ? `<${node.p?.name}>` : (node.p?.text ?? "")))
			.join("");
	return { ui, row, drawn, label };
}

const STYLES = { features: ["styles"] };

describe("the waiting line in Tern", () => {
	test.each([
		["both", waiting(3, 6), "Waiting for <users>3, <job>6", "3 agents and 6 jobs"],
		["only agents", waiting(1, 0), "Waiting for <users>1", "1 agent"],
		["only jobs, more running", waiting(0, 1, 1), "Waiting for <job>1 · 1 more running", "1 job · 1 more running"],
	])("draws the pills' icons, no theme symbol, and keeps the words: %s", async (_name, text, shown, words) => {
		const spec: WorkText = {
			shown: `Waiting for ${text.shown}`,
			words: `Waiting for ${text.words}`,
			drawn: ["Waiting for ", ...text.drawn],
		};
		const { ui, row, drawn, label } = await mounted(() => spec, "classic", STYLES);
		await using _ = ui;
		expect(label()).toBe(shown);
		const wire = JSON.stringify(row());
		for (const key of ["icon.agents", "icon.job"]) expect(wire).not.toContain(currentTheme().symbols.symbol(key));
		expect(row().p?.aria).toBe(`Waiting for ${words}`);
		expect(drawn()?.p).toMatchObject({ title: `Waiting for ${words}`, attrs: { "aria-hidden": "true" } });
		// The first label is what Tern reads as plain text.
		const first = flat(row()).find(node => node.p?.role === "omp.working.label");
		expect(first?.p).toMatchObject({ text: `Waiting for ${words}`, hidden: true });
	});

	test.each([
		["classic", "omp-working-label sweep classic"],
		["kitt", "omp-working-label sweep kitt"],
		["disabled", "omp-working-label"],
	] as const)("one sweep covers the text around the icons: %s", async (shimmer, look) => {
		const { ui, row, drawn } = await mounted(() => waiting(3, 6), shimmer, STYLES);
		await using _ = ui;
		expect(drawn()?.p?.class).toBe(look);
		expect(drawn()?.c).toHaveLength(1);
		expect(flat(row()).some(node => node.k === "shimmer")).toBe(false);
		expect([...ui.stylesheets().keys()]).toContain("omp-working-label");
	});

	test.each([
		["classic", true],
		["kitt", true],
		["disabled", false],
	] as const)("the band shows through the text, not the icons: %s", async (shimmer, sweeps) => {
		const { ui, drawn } = await mounted(() => waiting(3, 6), shimmer, STYLES);
		await using _ = ui;
		const root = drawn();
		if (!root) throw new Error("the label is not drawn");
		const nodes = flat(root);
		const painted = inks(root, ui.stylesheets().get("omp-working-label") ?? "");
		const resting = painted[0];
		expect(resting).toBeDefined();
		expect(resting).not.toBe("transparent");
		// The gradient lies under the glyphs: an opaque one hides the band, a clear one without a band is invisible.
		const text = sweeps ? "transparent" : resting;
		expect(painted.filter((_ink, i) => nodes[i]?.p?.text !== undefined)).toEqual([text, text]);
		expect(painted.filter((_ink, i) => nodes[i]?.k === "icon")).toEqual([resting, resting]);
	});

	test("the label holds still when Tern reduces motion", async () => {
		const { ui, drawn } = await mounted(() => waiting(3, 6), "classic", STYLES);
		await using _ = ui;
		ui.send({ ev: "motion", reduce: true });
		expect(drawn()?.p?.class).toBe("omp-working-label");
	});

	test("a new count keeps the sweeping node, and a kind that ends goes with its icon", async () => {
		const text = signal(waiting(2, 1));
		const { ui, label } = await mounted(text, "classic", STYLES);
		await using _ = ui;
		const line = ui.node("el", "line").id;
		expect(label()).toBe("<users>2, <job>1");
		text.set(waiting(1, 1));
		expect(label()).toBe("<users>1, <job>1");
		text.set(waiting(0, 1));
		expect(label()).toBe("<job>1");
		expect(ui.node("el", "line").id).toBe(line);
	});

	test("a wait for another kind changes the icon and the words when the theme draws both kinds alike", async () => {
		const symbols = new ThemeSymbols({ preset: "unicode", overrides: { "icon.agents": "●", "icon.job": "●" } });
		const text = signal(waiting(1, 0, 0, symbols));
		const { ui, row, drawn, label } = await mounted(text, "classic", STYLES);
		await using _ = ui;
		expect(label()).toBe("<users>1");
		text.set(waiting(0, 1, 0, symbols));
		expect(label()).toBe("<job>1");
		expect(row().p?.aria).toBe("1 job");
		expect(drawn()?.p?.title).toBe("1 job");
	});

	test.each([
		["no program stylesheets", {}],
		["no `el` nodes", { ...STYLES, kinds: ["col", "row", "text", "shimmer", "icon", "spinner", "elapsed", "kbd"] }],
	])("a Tern with %s keeps the counts as text", async (_name, options) => {
		const { ui, row, drawn } = await mounted(() => waiting(3, 6), "classic", options);
		await using _ = ui;
		expect(drawn()).toBeUndefined();
		const label = flat(row()).find(node => node.p?.role === "omp.working.label");
		expect(label?.k).toBe("shimmer");
		expect(JSON.stringify(label?.p?.spans)).toMatch(/3.*6/);
	});
});
