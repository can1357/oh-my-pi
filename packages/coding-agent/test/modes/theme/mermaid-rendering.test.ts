import { afterAll, describe, expect, it } from "bun:test";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { mermaidRows } from "@oh-my-pi/pi-tui/text/markdown/mermaid";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	cfgTuiMermaidBoxBorderPadding,
	cfgTuiMermaidPaddingX,
	cfgTuiMermaidPaddingY,
} from "../../../src/modes/settings";
import { Settings } from "../../../src/config/settings";
import { buildSystemPrompt } from "../../../src/system-prompt";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

await Settings.init({ inMemory: true });

describe("Mermaid rendering setting", () => {
	it("loads spacing independently, preserving zero box padding and rejecting invalid values", async () => {
		using dir = TempDir.createSync("omp-mermaid-");
		const config = dir.join("config.yml");
		const spacing = async (tui: object) => {
			await Bun.write(config, JSON.stringify({ tui }));
			const settings = await Settings.loadIsolated({ inMemory: true, configFiles: [config] });
			return [
				cfgTuiMermaidPaddingX.get(settings),
				cfgTuiMermaidPaddingY.get(settings),
				cfgTuiMermaidBoxBorderPadding.get(settings),
			];
		};
		expect(await spacing({})).toEqual([5, 5, 1]);
		expect(await spacing({ mermaidPaddingY: 1, mermaidBoxBorderPadding: 0 })).toEqual([5, 1, 0]);
		expect(await spacing({ mermaidPaddingX: 2, mermaidPaddingY: 1, mermaidBoxBorderPadding: 0 })).toEqual([2, 1, 0]);
		await expect(spacing({ mermaidPaddingX: 1.5 })).rejects.toThrow("tui.mermaidPaddingX");
		await expect(spacing({ mermaidPaddingY: 0 })).rejects.toThrow("tui.mermaidPaddingY");
		await expect(spacing({ mermaidPaddingY: "2" })).rejects.toThrow("tui.mermaidPaddingY");
		await expect(spacing({ mermaidBoxBorderPadding: -1 })).rejects.toThrow("tui.mermaidBoxBorderPadding");
		await expect(spacing({ mermaidBoxBorderPadding: 21 })).rejects.toThrow("tui.mermaidBoxBorderPadding");
	});

	it("removes the Mermaid prompt note when rendering is disabled", async () => {
		const { systemPrompt } = await buildSystemPrompt({
			renderMermaid: false,
			contextFiles: [],
			skills: [],
			toolNames: [],
			workspaceTree: { rootPath: "/tmp/project", rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		expect(systemPrompt.join("\n")).not.toContain("```mermaid");
	});

	it("falls back to a highlighted code fence when rendering is disabled", () => {
		const rows = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```", 80, {
			theme: loadThemeSync("dark"),
			mermaid: false,
		});
		const lines = plainRows(rows).join("\n");
		for (const text of ["```mermaid", "graph TD", "-->"]) expect(lines).toContain(text);
	});

	it("draws Mermaid structure with the muted token and labels with the text token", () => {
		// Titanium's border tokens are near-background, so it exposes a regression to UI-chrome strokes.
		const titanium = loadThemeSync("titanium", { depth: "truecolor" });
		// The foreground a token draws with (terminal-default colors resolved, as the diagram palette does).
		const sgr = (token: "muted" | "text" | "border" | "borderMuted") =>
			/^\x1b\[[0-9;]*m/.exec(titanium.fgResolved(token, "x"))?.[0] ?? "";
		const muted = sgr("muted");
		const text = sgr("text");
		expect(new Set([muted, text, sgr("border"), sgr("borderMuted")]).size).toBe(4);

		const rendered = mermaidRows("stateDiagram-v2\n  [*] --> Capture\n  Capture --> [*]", 80, titanium)?.join("\n");
		if (rendered === undefined) throw new Error("Mermaid diagram did not render");
		for (const glyph of "╔║╚") expect(rendered).toContain(`${muted}${glyph}`);
		for (const glyph of "╔═╗║╚╝") expect(rendered).not.toContain(`${text}${glyph}`);
		expect(rendered).not.toContain(sgr("border"));
		expect(rendered).not.toContain(sgr("borderMuted"));
		const labels = mermaidRows("flowchart TD\n  A[x=y]\n  B[status=#1]", 80, titanium)?.join("\n");
		expect(labels).toContain(`${text}x=y`);
		expect(labels).toContain(`${text}status=#1`);
	});
});
