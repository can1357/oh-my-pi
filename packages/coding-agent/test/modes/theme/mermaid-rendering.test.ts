import { afterAll, describe, expect, it } from "bun:test";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { mermaidRows } from "@oh-my-pi/pi-tui/text/markdown/mermaid";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Settings } from "../../../src/config/settings";
import { buildSystemPrompt } from "../../../src/system-prompt";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

await Settings.init({ inMemory: true });

describe("Mermaid rendering setting", () => {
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

	it("shows ER source instead of clipping boxes and restores the diagram when widened", () => {
		const source = "```mermaid\nerDiagram\nPERSON ||--o{ ADDRESS : lives_at\n```";
		const theme = loadThemeSync("dark");
		const render = (width: number) => plainRows(renderMarkdown(source, width, { theme })).join("\n");
		const wide = render(80);
		expect(wide).toContain("┌");
		expect(wide).not.toContain("erDiagram");
		const narrow = render(28);
		for (const text of ["erDiagram", "PERSON", "ADDRESS", "lives_at"]) expect(narrow).toContain(text);
		for (const width of [29, 30, 31, 32, 33, 80]) expect(render(width)).toBe(wide);
	});

	it("falls back to a code fence for newline-heavy ER input", () => {
		const theme = loadThemeSync("dark");
		const body = `erDiagram\n${"\n".repeat(550_000)}A ||--o{ B : owns`;
		expect(mermaidRows(body, 80, theme)).toBeUndefined();
		// Exercise the full fence path without allocating half a million Markdown rows.
		const source = `\`\`\`mermaid\nerDiagram\n%% ${"x".repeat(65_536)}\nA ||--o{ B : owns\n\`\`\``;
		const rows = plainRows(renderMarkdown(source, 80, { theme }));
		expect(rows[0]).toContain("```mermaid");
		expect(rows.some(row => row.includes("owns"))).toBe(true);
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
