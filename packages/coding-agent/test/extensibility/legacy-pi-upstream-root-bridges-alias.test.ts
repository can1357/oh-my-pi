import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import * as host from "@oh-my-pi/pi-tui";
import * as levels from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	installLegacyPiSpecifierShim,
	PI_TUI_MIGRATION_DOC,
	PiTuiImportError,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { loadLegacy, src, useFixtureDirs } from "../helpers/tcodingagen27";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

// Bun's static named-export check fails a whole plugin on one missing symbol: pi-optchat imports
// `getCurrentSystemMessage` (pi-ai root) and `parseSkillBlock` (pi-coding-agent root). Legacy
// pi-tui is gone; importing it fails with an error naming the migration.
installLegacyPiSpecifierShim();
const writeDir = useFixtureDirs("omp-legacy-upstream-bridges-");
const loadSource = async (...lines: string[]) => loadLegacy(await writeDir({ "index.ts": src(...lines) }));
const loadError = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(caught: unknown) => caught as PiTuiImportError,
	);

describe("legacy aliased-scope roots resolve the upstream 1.1.0 bridges", () => {
	it("resolves getCurrentSystemMessage/getCurrentTools from the pi-ai root and parseSkillBlock from the coding-agent root", async () => {
		const loaded = await loadSource(
			'import { getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";',
			'import { parseSkillBlock } from "@earendil-works/pi-coding-agent";',
			'const read = { name: "read", description: "r", parameters: {} };',
			"export const replayed = getCurrentSystemMessage([",
			'  { role: "system", content: "Base.", toolsAdded: [read], timestamp: 5 },',
			'  { role: "system", content: "More.", timestamp: 7 },',
			"]);",
			'export const tools = getCurrentTools([{ role: "system", toolsAdded: [read] }]).map(t => t.name);',
			'export const parsed = parseSkillBlock(\'<skill name="s" location="/l">\\nbody\\n</skill>\');',
		);
		expect(loaded.replayed).toMatchObject({
			content: "Base.\n\nMore.",
			timestamp: 5,
			toolsAdded: [{ name: "read" }],
		});
		expect(loaded.tools).toEqual(["read"]);
		expect(loaded.parsed).toMatchObject({ name: "s", content: "body" });
	});

	it.each([
		"@mariozechner/pi-tui",
		"@earendil-works/pi-tui/components/editor",
		"@oh-my-pi/pi-tui/prompt/custom-editor",
	])("rejects an import of %s with the pi-tui migration error", async specifier => {
		const error = await loadError(loadSource(`import { Text } from "${specifier}";`, "export const probe = Text;"));
		expect(error).toBeInstanceOf(PiTuiImportError);
		expect(error?.specifier).toBe(specifier);
		expect(error?.message).toContain("@oh-my-pi/pi-tui");
		expect(error?.message).toContain(PI_TUI_MIGRATION_DOC);
	});

	it("rejects pi-tui reached through a relative module and a require()", async () => {
		const dir = await writeDir({
			"index.ts": 'export { probe } from "./ui";\n',
			"ui.cjs": 'exports.probe = require("@mariozechner/pi-tui").Text;\n',
			"ui.ts": 'export { probe } from "./ui.cjs";\n',
		});
		const error = await loadError(loadLegacy(dir));
		expect(error).toBeInstanceOf(PiTuiImportError);
		expect(error?.importerPath).toEndWith("ui.cjs");
	});

	it("fails the extension load with the actionable message", async () => {
		const dir = await writeDir({
			"index.ts":
				'import { Container } from "@mariozechner/pi-tui";\nexport default function extension() { return new Container(); }',
		});
		const prepared = await importExtensionModule(path.join(dir, "index.ts"), dir);
		expect(prepared.factory).toBeNull();
		expect(prepared.error).toStartWith("Failed to load extension: ");
		expect(prepared.error).toContain('imports "@mariozechner/pi-tui"');
		expect(prepared.error).toContain(PI_TUI_MIGRATION_DOC);
	});

	it("resolves @oh-my-pi/pi-tui to the host copy and old pi-tui helpers to where they live now", async () => {
		const loaded = await loadSource(
			'import { isUiNode, jsx } from "@oh-my-pi/pi-tui";',
			'import { concreteThinkingLevel, toReasoningEffort } from "@oh-my-pi/pi-tui/thinking";',
			'import { fuzzyMatch } from "@oh-my-pi/pi-tui/fuzzy";',
			'export const node = jsx("text", { text: "x" });',
			"export { isUiNode, concreteThinkingLevel, toReasoningEffort, fuzzyMatch };",
		);
		// Extension nodes must share the host's runtime.
		expect(host.isUiNode(loaded.node)).toBe(true);
		expect(loaded.isUiNode).toBe(host.isUiNode);
		expect(loaded.concreteThinkingLevel).toBe(levels.concreteThinkingLevel);
		expect(loaded.toReasoningEffort).toBe(levels.toReasoningEffort);
		expect(typeof loaded.fuzzyMatch).toBe("function");
	});
});
