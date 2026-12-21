/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { OAuthProviderInfo } from "@oh-my-pi/pi-ai/oauth/types";
import { createRoot, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { sgrPair } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SettingsHost } from "../../../../src/config/settings-defs";
import { createSettingsHost } from "../../../../src/config/settings-ui";
import { buildBrowserItems } from "../../../../src/modes/view-model/overlays/model-browser";
import type { ModelHubRegistry, ModelHubSource } from "../../../../src/modes/view-model/overlays/model-hub";
import type { ExtensionDashboardRuntime } from "../../../../src/extensibility/inventory/extension-dashboard";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import type { SessionMessageEntry } from "../../../../src/session/session-entries";
import { SelectField, SelectFieldModel } from "../../../../src/ui/forms";
import { ExtensionDashboard } from "../../../../src/ui/overlays/panels/extensions-dashboard";
import { ExtensionDashboardModel } from "../../../../src/ui/overlays/panels/extensions-dashboard-model";
import {
	HistorySearch,
	type HistorySearchEntry,
	type HistorySource,
} from "../../../../src/ui/overlays/pickers/history-search";
import { ModelBrowser } from "../../../../src/ui/overlays/pickers/model-browser";
import { ModelBrowserState } from "../../../../src/ui/overlays/pickers/model-browser-state";
import { ModelHub } from "../../../../src/ui/overlays/pickers/model-hub";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { ModelPicker, type ModelPickerRegistry } from "../../../../src/ui/overlays/pickers/model-picker";
import { OAuthSelector, type OAuthSelectorAuthSource } from "../../../../src/ui/overlays/pickers/oauth-selector";
import { SelectSheet } from "../../../../src/ui/overlays/pickers/select-sheet";
import { TreeSelector, type TreeSelectorNode } from "../../../../src/ui/overlays/pickers/tree-selector";
import { type PluginItem, PluginSelector } from "../../../../src/ui/overlays/plugins/selector";
import { SettingsWindow } from "../../../../src/ui/overlays/settings/settings";
import { mountSessionSelector, sessionEntry } from "../../../helpers/session-selector";
import { model, source } from "./model-fixtures";

const theme = loadThemeSync("dark");
const [selectedBgSgr] = sgrPair(text => theme.bg("selectedBg", text));
const restoreTheme = currentTheme();
const terminals: TestTerminal[] = [];

afterEach(() => {
	for (const term of terminals.splice(0)) term.dispose();
	setCurrentTheme(restoreTheme);
});

describe("overflow picker and panel scrollbar mouse interaction", () => {
	test("SessionSelector (/resume) highlights hover and scrolls to the bottom via scrollbar track click and drag", () => {
		setCurrentTheme(theme);
		const many = Array.from({ length: 24 }, (_, i) =>
			sessionEntry(
				`s${String(i).padStart(2, "0")}`,
				`Session ${String(i).padStart(2, "0")}`,
				`2024-01-${String(28 - (i % 25)).padStart(2, "0")}T00:00:00Z`,
			),
		);
		const picker = mountSessionSelector({ sessions: many }, { columns: 80, rows: 16 });
		terminals.push(picker.term);
		picker.term.render();

		const initial = picker.term.screen();
		const row0 = initial.findIndex(line => line.includes("Session 00"));
		const row1 = initial.findIndex(line => line.includes("Session 01"));
		expect(row0).toBeGreaterThan(-1);
		expect(row1).toBeGreaterThan(row0);

		// Hover highlights Session 01.
		picker.term.mouse({ action: "move", button: "none", row: row1, col: 6, mods: [] });
		picker.term.render();
		expect(picker.term.rows()[row1]).toContain(selectedBgSgr);

		// Locate scrollbar column inside the session frame.
		const barCol = initial[row0]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);
		let barEnd = row0;
		while (barEnd + 1 < initial.length && /[█│]/.test(initial[barEnd + 1]![barCol] ?? "")) barEnd++;
		expect(barEnd).toBeGreaterThan(row0);

		// Click the bottom of the scrollbar track -> reveals Session 23.
		picker.term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.render();
		const row23 = picker.term.screen().findIndex(line => line.includes("Session 23"));
		expect(row23).toBeGreaterThan(-1);

		// Drag scrollbar thumb back to top outside the track -> reveals Session 00.
		picker.term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.mouse({ action: "drag", button: "left", row: row0, col: 4, mods: [] });
		picker.term.mouse({ action: "release", button: "left", row: row0, col: 4, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session 00"))).toBe(true);

		// Click bottom of track again, then click Session 23 twice to select & resume it.
		picker.term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.render();
		const targetRow = picker.term.screen().findIndex(line => line.includes("Session 23"));
		picker.term.mouse({ action: "press", button: "left", row: targetRow, col: 6, mods: [] });
		picker.term.mouse({ action: "press", button: "left", row: targetRow, col: 6, mods: [] });
		expect(picker.picked.map(s => s.id)).toEqual(["s23"]);
	});

	test("SessionSelector invalidates stale scroll pin on query change and clips scrollbar hits on term.fill truncation", () => {
		setCurrentTheme(theme);
		// Every entry contains "match", so typing "match" keeps count and selected session identical while changing the query key.
		const many = Array.from({ length: 16 }, (_, i) =>
			sessionEntry(
				`s${String(i).padStart(2, "0")}`,
				`Session match ${String(i).padStart(2, "0")}`,
				`2024-01-${String(28 - (i % 25)).padStart(2, "0")}T00:00:00Z`,
			),
		);
		const picker = mountSessionSelector({ sessions: many }, { columns: 80, rows: 14 });
		terminals.push(picker.term);
		picker.term.render();
		const initial = picker.term.screen();
		const row0 = initial.findIndex(line => line.includes("Session match 00"));
		const barCol = initial[row0]!.indexOf("█");
		let barEnd = row0;
		while (barEnd + 1 < initial.length && /[█│]/.test(initial[barEnd + 1]![barCol] ?? "")) barEnd++;

		// Pin viewport at the bottom (Session match 15 visible, Session match 00 scrolled off).
		picker.term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 15"))).toBe(true);
		expect(picker.term.screen().some(line => line.includes("Session match 00"))).toBe(false);

		// Typing "match" changes query key even though count (16) and selected item (s00) stay identical -> must unpin to s00.
		picker.term.type("match");
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 00"))).toBe(true);
		// Hovering afterwards must not revive the stale pin.
		picker.term.mouse({ action: "move", button: "none", row: row0 + 1, col: 6, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 00"))).toBe(true);

		// Scrolling wheel down after query invalidation must step selection to Session match 01 rather than panning s00 away.
		picker.term.mouse({ action: "press", button: "wheel-down", row: row0 + 1, col: 6, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 00"))).toBe(true);
		expect(picker.term.screen().some(line => line.includes("❯") && line.includes("Session match 01"))).toBe(true);

		// Keyboard Down then Up round-trip after scrollbar pin must not teleport back to the old bottom pin.
		picker.term.press("up");
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("❯") && line.includes("Session match 00"))).toBe(true);
		picker.term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 15"))).toBe(true);
		expect(picker.term.screen().some(line => line.includes("Session match 00"))).toBe(false);
		picker.term.press("down");
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 01"))).toBe(true);
		picker.term.press("up");
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Session match 00"))).toBe(true);
		expect(picker.term.screen().some(line => line.includes("Session match 15"))).toBe(false);

		// Short terminal where an entry with a long heading + detail exceeds fill room: scrollbar hit height must stay clipped above footer.
		const shortPicker = mountSessionSelector({ sessions: many }, { columns: 70, rows: 9 });
		terminals.push(shortPicker.term);
		shortPicker.term.render();
		const shortScreen = shortPicker.term.screen();
		const footerRow = shortScreen.findIndex(line => line.includes("navigate") || line.includes("cancel"));
		expect(footerRow).toBeGreaterThan(0);
		const shortRow0 = shortScreen.findIndex(line => line.includes("Session match 00"));
		const shortBarCol = shortScreen[shortRow0]?.indexOf("█") ?? -1;
		if (shortBarCol > 0) {
			shortPicker.term.mouse({ action: "press", button: "left", row: footerRow, col: shortBarCol, mods: [] });
			shortPicker.term.mouse({ action: "release", button: "left", row: footerRow, col: shortBarCol, mods: [] });
			shortPicker.term.render();
			expect(shortPicker.term.screen().some(line => line.includes("Session match 00"))).toBe(true);
		}
	});

	test("ModelPicker (/model) highlights hovered rows, clears on scrollbar/leave, and scrolls via scrollbar drag", () => {
		setCurrentTheme(theme);
		const models: Model[] = Array.from({ length: 22 }, (_, i) =>
			model("openai", `gpt-item-${String(i).padStart(2, "0")}`),
		);
		const registry: ModelPickerRegistry = {
			getError: () => undefined,
			getAvailable: () => models,
			getAll: () => models,
			refreshIfStale: async () => false,
		};
		const picked: string[] = [];
		const term = createTestTerminal(
			() => ({
				layer: (
					<ModelPicker
						source={source({ default: "openai/gpt-item-00" }, [])}
						registry={registry}
						scopedModels={models.map(entry => ({ model: entry }))}
						callbacks={{
							onPick: (_m, selector) => picked.push(selector),
							onPickRole: () => {},
							onPickTask: () => {},
							onKeepThinking: () => {},
							onCancel: () => {},
						}}
						options={{ currentSelector: "openai/gpt-item-00" }}
						terminalRows={() => 24}
					/>
				),
			}),
			{ columns: 90, rows: 24, theme },
		);
		terminals.push(term);
		term.render();

		const initial = term.screen();
		// Row 1 is the status bar; locate the actual model rows inside the list body (after search + blank).
		const barCol = initial.find(line => line.includes("█"))!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);
		const row0 = initial.findIndex(line => line[barCol] === "█");
		expect(row0).toBeGreaterThan(2);
		let barEnd = row0;
		while (barEnd + 1 < initial.length && /[█│]/.test(initial[barEnd + 1]![barCol] ?? "")) barEnd++;
		expect(barEnd).toBeGreaterThan(row0);
		const hoverRow = initial.findIndex((line, r) => r > row0 && r <= barEnd && line.includes("gpt-item-"));
		expect(hoverRow).toBeGreaterThan(row0);

		// Hovering an unselected model row highlights it with selectedBg.
		term.mouse({ action: "move", button: "none", row: hoverRow, col: 8, mods: [] });
		term.render();
		expect(term.rows()[hoverRow]).toContain(selectedBgSgr);

		// Hovering scrollbar column clears row hover highlight.
		term.mouse({ action: "move", button: "none", row: hoverRow, col: barCol, mods: [] });
		term.render();
		expect(term.rows()[hoverRow]).not.toContain(selectedBgSgr);

		// Dragging scrollbar to bottom reveals the tail item (not visible initially) and clicking picks it.
		const targetId = initial.some(line => line.includes("gpt-item-21")) ? "gpt-item-01" : "gpt-item-21";
		expect(initial.some(line => line.includes(targetId))).toBe(false);
		term.mouse({ action: "press", button: "left", row: row0, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: barEnd, col: 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: 4, mods: [] });
		term.render();
		const targetRow = term.screen().findIndex((line, r) => r >= row0 && r <= barEnd && line.includes(targetId));
		expect(targetRow).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: targetRow, col: 8, mods: [] });
		term.mouse({ action: "press", button: "left", row: targetRow, col: 8, mods: [] });
		expect(picked).toEqual([`openai/${targetId}`]);
	});

	test("ModelHub (/models) pages Roles down on ↓ click, avoids hover highlight on scrollbar column, and drags model scrollbar", () => {
		setCurrentTheme(theme);
		const models: Model[] = Array.from({ length: 24 }, (_, i) =>
			model("openai", `hub-model-${String(i).padStart(2, "0")}`),
		);
		const roleIds = Array.from({ length: 18 }, (_, i) => `role-${String(i).padStart(2, "0")}`);
		const roleMap: Record<string, string> = {};
		for (let i = 0; i < roleIds.length; i++) roleMap[roleIds[i]!] = `openai/hub-model-${String(i).padStart(2, "0")}`;
		const hubSource: ModelHubSource = {
			revision: 0,
			disabledProviders: [],
			fallbackChains: {},
			modelRoleStorage: "global",
			cycleOrder: [roleIds[0]!],
			getProjectModelRole: () => undefined,
			getGlobalModelRole: role => roleMap[role],
			getModelRoleSource: () => "global",
			defaultThinkingLevel: "high",
			modelProviderOrder: [],
			knownRoleIds: roleIds,
			mruOrder: [],
			modelPerf: new Map(),
			getModelRole: role => roleMap[role],
			getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
			defaultRoleChain: () => [],
			resolveRoleValue: value => ({
				model: models.find(entry => `${entry.provider}/${entry.id}` === value),
				explicitThinkingLevel: false,
			}),
		};
		const hubRegistry: ModelHubRegistry = {
			getError: () => undefined,
			getAvailable: () => models,
			getAll: () => models,
			authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
			getDiscoverableProviders: () => [],
			getProviderDiscoveryState: () => undefined,
			find: (provider, id) => models.find(entry => entry.provider === provider && entry.id === id),
			refreshIfStale: async () => false,
			refreshProvider: async () => {},
		};
		let hubState!: ModelHubState;
		const term = createTestTerminal(
			() => ({
				layer: (
					<ModelHub
						source={hubSource}
						registry={hubRegistry}
						scopedModels={models.map(entry => ({ model: entry }))}
						callbacks={{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {} }}
						options={{ currentSelector: () => "openai/hub-model-00" }}
						terminalRows={() => 14}
						onState={state => {
							hubState = state;
						}}
					/>
				),
			}),
			{ columns: 84, rows: 14, theme },
		);
		terminals.push(term);
		term.render();

		// 1. In Roles view, scroll until `↑ 1 more   ↓ N more` appears, then click directly on `↓` -> must page DOWN, not UP.
		hubState.clickSidebarEntry("roles");
		term.render();
		// Advance selection one step at a time until window.start === 1 (single-digit above count).
		for (let i = 0; i < 12 && hubState.rolesWindow().start < 1; i++) {
			hubState.handleKey({ id: "down", kind: "press", raw: "\x1b[B" });
		}
		term.render();
		expect(hubState.rolesWindow().start).toBeGreaterThanOrEqual(1);
		expect(hubState.rolesWindow().start).toBeLessThan(10);
		const overflowRow = term.screen().findIndex(line => line.includes("↑ ") && line.includes("↓ "));
		expect(overflowRow).toBeGreaterThan(-1);
		const downCol = term.screen()[overflowRow]!.indexOf("↓");
		const upCol = term.screen()[overflowRow]!.indexOf("↑");
		expect(downCol).toBeGreaterThan(upCol);
		const roleBeforeDown = hubState.roleIndex;
		term.mouse({ action: "press", button: "left", row: overflowRow, col: downCol, mods: [] });
		term.render();
		expect(hubState.roleIndex).toBeGreaterThan(roleBeforeDown);
		// Clicking `↑` on the overflow indicator pages UP.
		const overflowRow2 = term.screen().findIndex(line => line.includes("↑ "));
		const upCol2 = term.screen()[overflowRow2]!.indexOf("↑");
		const roleBeforeUp = hubState.roleIndex;
		term.mouse({ action: "press", button: "left", row: overflowRow2, col: upCol2, mods: [] });
		term.render();
		expect(hubState.roleIndex).toBeLessThan(roleBeforeUp);

		// 2. Switch to All models browser view: hover on scrollbar column clears hover, dragging scrollbar reaches tail.
		hubState.clickSidebarEntry("all");
		term.render();
		const m0Row = term.screen().findIndex(line => line.includes("█"));
		expect(m0Row).toBeGreaterThan(-1);
		const barCol = term.screen()[m0Row]!.lastIndexOf("█");
		expect(barCol).toBeGreaterThan(0);
		// Hover a normal row first, then move onto the scrollbar column: browser hover must clear.
		term.mouse({ action: "move", button: "none", row: m0Row + 1, col: barCol - 8, mods: [] });
		term.render();
		expect(term.rows()[m0Row + 1]).toContain(selectedBgSgr);
		term.mouse({ action: "move", button: "none", row: m0Row + 1, col: barCol, mods: [] });
		term.render();
		expect(term.rows()[m0Row + 1]).not.toContain(selectedBgSgr);

		// Wheel on the scrollbar column pans the model list without highlighting the adjacent row.
		const startBeforeWheel = hubState.browser.start;
		term.mouse({ action: "press", button: "wheel-down", row: m0Row + 1, col: barCol, mods: [] });
		term.render();
		expect(hubState.browser.start).toBeGreaterThan(startBeforeWheel);
		expect(hubState.browser.view(() => "").hovered).toBeNull();
		expect(term.rows()[m0Row + 1]).not.toContain(selectedBgSgr);

		// Scroll back to top before dragging scrollbar thumb to bottom.
		hubState.browser.scrollTo(0);
		term.render();

		let barEnd = m0Row;
		while (barEnd + 1 < term.screen().length && /[█│]/.test(term.screen()[barEnd + 1]![barCol] ?? "")) barEnd++;
		expect(barEnd).toBeGreaterThan(m0Row);
		const startBeforeDrag = hubState.browser.start;
		term.mouse({ action: "press", button: "left", row: m0Row, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: barEnd, col: 10, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: 10, mods: [] });
		term.render();
		expect(hubState.browser.start).toBeGreaterThan(startBeforeDrag);
		expect(term.screen().some(line => line.includes("hub-model-23"))).toBe(true);
	});

	test("ModelBrowser (/models) supports scrollbar track click and capturePointer drag", () => {
		const models = Array.from({ length: 24 }, (_, i) => model("openai", `model-${String(i).padStart(2, "0")}`));
		const browser = new ModelBrowserState(source({}, []));
		browser.setItems(buildBrowserItems(models));
		browser.setMaxVisible(6);
		const activated: string[] = [];
		browser.onActivate = item => activated.push(item.id);

		const term = createTestTerminal(() => ({ layer: <ModelBrowser browser={browser} /> }), {
			columns: 80,
			rows: 16,
			theme,
		});
		terminals.push(term);
		term.render();

		const initial = term.screen();
		const topRow = initial.findIndex(line => line.includes("model-00"));
		expect(topRow).toBeGreaterThan(-1);
		const barCol = initial[topRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Wheel on the scrollbar column pans without highlighting the adjacent model row.
		const startBeforeBarWheel = browser.start;
		term.mouse({ action: "press", button: "wheel-down", row: topRow + 1, col: barCol, mods: [] });
		term.render();
		expect(browser.start).toBeGreaterThan(startBeforeBarWheel);
		expect(browser.view(() => "").hovered).toBeNull();
		expect(term.rows()[topRow + 1]).not.toContain(selectedBgSgr);
		browser.scrollTo(0);
		term.render();

		// Track click at bottom jumps to tail (model-23).
		term.mouse({ action: "press", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("model-23"))).toBe(true);

		// Grab thumb and drag up outside the track -> back to model-00.
		term.mouse({ action: "press", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: topRow, col: 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: topRow, col: 4, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("model-00"))).toBe(true);

		// Track click to bottom, then click model-23 twice to select & activate.
		term.mouse({ action: "press", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.render();
		const m23Row = term.screen().findIndex(line => line.includes("model-23"));
		expect(m23Row).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: m23Row, col: 8, mods: [] });
		term.mouse({ action: "press", button: "left", row: m23Row, col: 8, mods: [] });
		expect(activated).toEqual(["model-23"]);
	});

	test("ExtensionDashboard (/skills & /mcp) handles list/inspector scrollbar drag, search unpin, bar hover clear, start sync, and narrow separator guard", async () => {
		setCurrentTheme(theme);
		const longBody = Array.from({ length: 40 }, (_, i) => `Inspector detail line ${String(i).padStart(2, "0")}`).join(
			"\n",
		);
		const extensions: Extension[] = Array.from({ length: 24 }, (_, i) => ({
			id: `skill:skill-${String(i).padStart(2, "0")}`,
			kind: "skill",
			name: `skill-${String(i).padStart(2, "0")}`,
			displayName: `skill-${String(i).padStart(2, "0")}`,
			description: `Skill description ${i}`,
			path: `/home/u/.omp/skills/skill-${i}/SKILL.md`,
			source: { provider: "native", providerName: "OMP", level: "user" },
			state: "active",
			raw: { content: longBody },
		}));
		const disabled: string[] = [];
		const provs = [{ id: "native", displayName: "OMP", enabled: true }];
		const runtime: ExtensionDashboardRuntime = {
			getDisabledExtensions: () => disabled,
			setExtensionDisabled: (id, off) => {
				const idx = disabled.indexOf(id);
				if (off && idx < 0) disabled.push(id);
				else if (!off && idx >= 0) disabled.splice(idx, 1);
			},
			getToggleBlocks: () => ({ ids: new Map() }),
			getProviders: () => provs,
			loadExtensions: async () => extensions,
			toggleProvider: () => true,
			persistMcpToggle: async () => {},
			applyMcpToggle: async () => {},
			subscribeMcpChanges: () => [],
		};
		const modelState = await ExtensionDashboardModel.create({
			runtime,
			terminal: { theme: () => theme, size: () => ({ columns: 90, rows: 16 }) },
		});
		// Expand inspector preview so the right pane overflows and renders its own scrollbar.
		modelState.inspector.toggleExpanded();

		const term = createTestTerminal(() => ({ layer: <ExtensionDashboard model={modelState} /> }), {
			columns: 90,
			rows: 16,
			theme,
		});
		terminals.push(term);
		term.render();

		const initial = term.screen();
		const firstListRow = initial.findIndex(line => line.includes("Skills (24)"));
		expect(firstListRow).toBeGreaterThan(-1);
		const barCol = initial[firstListRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);
		let barEnd = firstListRow;
		while (barEnd + 1 < initial.length && /[█│]/.test(initial[barEnd + 1]![barCol] ?? "")) barEnd++;
		expect(barEnd).toBeGreaterThan(firstListRow);

		// 1. Hovering or non-captured dragging on the left list scrollbar column clears hover instead of highlighting adjacent rows.
		term.mouse({ action: "move", button: "none", row: firstListRow + 1, col: barCol - 4, mods: [] });
		term.render();
		expect(modelState.list.hovered).not.toBeNull();
		term.mouse({ action: "move", button: "none", row: firstListRow + 1, col: barCol, mods: [] });
		term.render();
		expect(modelState.list.hovered).toBeNull();
		term.mouse({ action: "drag", button: "left", row: firstListRow + 2, col: barCol, mods: [] });
		term.render();
		expect(modelState.list.hovered).toBeNull();
		term.mouse({ action: "move", button: "none", row: firstListRow + 2, col: barCol - 4, mods: [] });
		term.render();
		expect(modelState.list.hovered).not.toBeNull();
		term.mouse({ action: "drag", button: "left", row: firstListRow + 2, col: barCol, mods: [] });
		term.render();
		expect(modelState.list.hovered).toBeNull();

		// 2. Track click bottom -> reveals skill-23; bottom row skill-23 is hoverable and clickable at 90x16.
		term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		term.render();
		const row23At90x16 = term.screen().findIndex(line => line.includes("skill-23"));
		expect(row23At90x16).toBeGreaterThan(-1);
		expect(modelState.list.scrollPinned).toBe(true);
		term.mouse({ action: "move", button: "none", row: row23At90x16, col: barCol - 4, mods: [] });
		term.render();
		const hoveredRow90x16 =
			modelState.list.hovered !== null ? modelState.list.rows[modelState.list.hovered] : undefined;
		expect(hoveredRow90x16?.type === "extension" ? hoveredRow90x16.item.id : null).toBe("skill:skill-23");
		term.mouse({ action: "press", button: "left", row: row23At90x16, col: barCol - 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: row23At90x16, col: barCol - 4, mods: [] });
		term.render();
		expect(modelState.list.selectedExtension()?.id).toBe("skill:skill-23");
		expect(term.screen().some(line => line.includes("skill-23"))).toBe(true);

		// Re-pin at top so step 3 verifies search typing clears scrollPinned.
		term.mouse({ action: "press", button: "left", row: firstListRow, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstListRow, col: barCol, mods: [] });
		term.render();
		expect(modelState.list.scrollPinned).toBe(true);

		// 3. Typing a search character via key() clears scrollPinned so subsequent wheel moves selection instead of panning.
		modelState.key("s", "s");
		term.render();
		expect(modelState.list.scrollPinned).toBe(false);
		const selectedBeforeWheel = modelState.list.selected;
		term.mouse({ action: "press", button: "wheel-down", row: firstListRow + 1, col: 6, mods: [] });
		expect(modelState.list.selected).toBeGreaterThan(selectedBeforeWheel);
		modelState.clearSearch();
		term.render();

		// 4. When scrollPinned is false and selection advances past painted listVisible (< model.list.maxVisible), clicking the painted thumb must not jump.
		modelState.list.maxVisible = 20;
		modelState.list.scrollOffset = 0;
		modelState.list.scrollPinned = false;
		modelState.list.selected = 10;
		modelState.touch();
		term.render();
		const paintedThumbRow = term.screen().findIndex((line, r) => r >= firstListRow && line[barCol] === "█");
		expect(paintedThumbRow).toBeGreaterThan(firstListRow);
		term.mouse({ action: "press", button: "left", row: paintedThumbRow, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: paintedThumbRow, col: barCol, mods: [] });
		term.render();
		expect(modelState.list.scrollOffset).toBe(0);

		// 5. Select a skill row so inspector renders its expanded preview, then drag right inspector pane scrollbar.
		modelState.list.maxVisible = 10;
		modelState.list.selected = 0;
		modelState.key("down", undefined);
		modelState.inspector.toggleExpanded();
		if (!modelState.inspector.expanded) modelState.inspector.toggleExpanded();
		modelState.touch();
		term.render();
		const inspectorTop = firstListRow - 2;
		const inspectorBarCol = term.screen()[inspectorTop]!.lastIndexOf("█");
		expect(inspectorBarCol).toBeGreaterThan(barCol);
		let inspectorBarEnd = inspectorTop;
		while (
			inspectorBarEnd + 1 < term.screen().length &&
			/[█│]/.test(term.screen()[inspectorBarEnd + 1]![inspectorBarCol] ?? "")
		)
			inspectorBarEnd++;
		expect(inspectorBarEnd).toBeGreaterThan(inspectorTop);
		term.mouse({ action: "press", button: "left", row: inspectorTop, col: inspectorBarCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: inspectorBarEnd, col: 10, mods: [] });
		term.mouse({ action: "release", button: "left", row: inspectorBarEnd, col: 10, mods: [] });
		term.render();
		expect(modelState.inspectorScroll).toBeGreaterThan(0);

		// 6. Extremely narrow terminal (layout.right === 0): clicking the middle separator does not touch inspectorScroll.
		modelState.inspectorScroll = 0;
		modelState.touch();
		const narrowTerm = createTestTerminal(() => ({ layer: <ExtensionDashboard model={modelState} /> }), {
			columns: 10,
			rows: 16,
			theme,
		});
		terminals.push(narrowTerm);
		narrowTerm.render();
		narrowTerm.mouse({ action: "press", button: "left", row: inspectorTop + 3, col: 7, mods: [] });
		narrowTerm.mouse({ action: "release", button: "left", row: inspectorTop + 3, col: 7, mods: [] });
		expect(modelState.inspectorScroll).toBe(0);

		// 7. Standard 80x24 terminal: dragging left scrollbar to bottom reveals skill-23 on the last list row, which can be hovered and clicked.
		const standardModel = await ExtensionDashboardModel.create({
			runtime,
			terminal: { theme: () => theme, size: () => ({ columns: 80, rows: 24 }) },
		});
		const standardTerm = createTestTerminal(() => ({ layer: <ExtensionDashboard model={standardModel} /> }), {
			columns: 80,
			rows: 24,
			theme,
		});
		terminals.push(standardTerm);
		standardTerm.render();
		const stdInitial = standardTerm.screen();
		const stdFirstRow = stdInitial.findIndex(line => line.includes("Skills (24)"));
		expect(stdFirstRow).toBeGreaterThan(-1);
		const stdBarCol = stdInitial[stdFirstRow]!.indexOf("█");
		expect(stdBarCol).toBeGreaterThan(0);
		let stdBarEnd = stdFirstRow;
		while (stdBarEnd + 1 < stdInitial.length && /[█│]/.test(stdInitial[stdBarEnd + 1]![stdBarCol] ?? "")) stdBarEnd++;
		expect(stdBarEnd).toBeGreaterThan(stdFirstRow);

		standardTerm.mouse({ action: "press", button: "left", row: stdFirstRow, col: stdBarCol, mods: [] });
		standardTerm.mouse({ action: "drag", button: "left", row: stdBarEnd, col: 4, mods: [] });
		standardTerm.mouse({ action: "release", button: "left", row: stdBarEnd, col: 4, mods: [] });
		standardTerm.render();
		const row23At80x24 = standardTerm.screen().findIndex(line => line.includes("skill-23"));
		expect(row23At80x24).toBe(stdBarEnd);
		standardTerm.mouse({ action: "move", button: "none", row: row23At80x24, col: stdBarCol - 4, mods: [] });
		standardTerm.render();
		const hoveredRow80x24 =
			standardModel.list.hovered !== null ? standardModel.list.rows[standardModel.list.hovered] : undefined;
		expect(hoveredRow80x24?.type === "extension" ? hoveredRow80x24.item.id : null).toBe("skill:skill-23");
		standardTerm.mouse({ action: "press", button: "left", row: row23At80x24, col: stdBarCol - 4, mods: [] });
		standardTerm.mouse({ action: "release", button: "left", row: row23At80x24, col: stdBarCol - 4, mods: [] });
		standardTerm.render();
		expect(standardModel.list.selectedExtension()?.id).toBe("skill:skill-23");
	});

	test("ExtensionDashboard boundary keys, tall resize unpin, shrink wheel sync, and fullscreen focus loss clear hover", async () => {
		setCurrentTheme(theme);
		const extensions: Extension[] = Array.from({ length: 24 }, (_, i) => ({
			id: `skill:skill-${String(i).padStart(2, "0")}`,
			kind: "skill",
			name: `skill-${String(i).padStart(2, "0")}`,
			displayName: `skill-${String(i).padStart(2, "0")}`,
			description: `Skill description ${i}`,
			path: `/home/u/.omp/skills/skill-${i}/SKILL.md`,
			source: { provider: "native", providerName: "OMP", level: "user" },
			state: "active",
			raw: { content: `Body ${i}` },
		}));
		const disabled: string[] = [];
		const provs = [{ id: "native", displayName: "OMP", enabled: true }];
		const runtime: ExtensionDashboardRuntime = {
			getDisabledExtensions: () => disabled,
			setExtensionDisabled: (id, off) => {
				const idx = disabled.indexOf(id);
				if (off && idx < 0) disabled.push(id);
				else if (!off && idx >= 0) disabled.splice(idx, 1);
			},
			getToggleBlocks: () => ({ ids: new Map() }),
			getProviders: () => provs,
			loadExtensions: async () => extensions,
			toggleProvider: () => true,
			persistMcpToggle: async () => {},
			applyMcpToggle: async () => {},
			subscribeMcpChanges: () => [],
		};
		let termSize = { columns: 80, rows: 24 };
		const modelState = await ExtensionDashboardModel.create({
			runtime,
			terminal: { theme: () => theme, size: () => termSize },
		});
		const term = createTestTerminal(() => ({ layer: <ExtensionDashboard model={modelState} /> }), {
			columns: 80,
			rows: 24,
			theme,
			screen: () => "fullscreen",
		});
		terminals.push(term);
		term.render();

		const locateBar = () => {
			const screen = term.screen();
			const first = screen.findIndex(line => /[█│]/.test(line.slice(1, Math.floor(line.length / 2))));
			expect(first).toBeGreaterThan(-1);
			const col = screen[first]!.indexOf("█") > 0 ? screen[first]!.indexOf("█") : screen[first]!.indexOf("│");
			expect(col).toBeGreaterThan(0);
			let end = first;
			while (end + 1 < screen.length && /[█│]/.test(screen[end + 1]![col] ?? "")) end++;
			expect(end).toBeGreaterThan(first);
			return { first, end, col };
		};

		const listLines = (barCol: number) => term.screen().map(line => line.slice(0, barCol));

		// 1. At selected === 0, drag scrollbar to bottom then press Up -> unpins, returns viewport to top, and wheel advances selection.
		const bar80x24 = locateBar();
		term.mouse({ action: "press", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.render();
		expect(modelState.list.selected).toBe(0);
		expect(modelState.list.scrollPinned).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("Skills (24)"))).toBe(false);

		modelState.key("up", undefined);
		term.render();
		expect(modelState.list.selected).toBe(0);
		expect(modelState.list.scrollPinned).toBe(false);
		expect(listLines(bar80x24.col).some(line => line.includes("Skills (24)"))).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(false);

		term.mouse({ action: "press", button: "wheel-down", row: bar80x24.first + 1, col: 6, mods: [] });
		term.render();
		expect(modelState.list.selected).toBe(1);

		// 2. Select last row (selected === 24), drag scrollbar to top then press Down -> unpins and returns viewport to bottom.
		term.mouse({ action: "press", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.render();
		const row23 = listLines(bar80x24.col).findIndex(line => line.includes("skill-23"));
		expect(row23).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: row23, col: bar80x24.col - 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: row23, col: bar80x24.col - 4, mods: [] });
		term.render();
		expect(modelState.list.selected).toBe(24);

		term.mouse({ action: "press", button: "left", row: bar80x24.first, col: bar80x24.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: bar80x24.first, col: bar80x24.col, mods: [] });
		term.render();
		expect(modelState.list.scrollPinned).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-00"))).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(false);

		modelState.key("down", undefined);
		term.render();
		expect(modelState.list.selected).toBe(24);
		expect(modelState.list.scrollPinned).toBe(false);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-00"))).toBe(false);

		// 3. Grow terminal tall so overflow disappears (both with and without wheeling at top), then shrink back: stale pin does not resurrect.
		modelState.list.resetSelection();
		modelState.touch();
		term.render();
		term.mouse({ action: "press", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.render();
		expect(modelState.list.scrollPinned).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(true);

		// 3a. Resize tall (no overflow) -> render -> shrink back with no input in between.
		termSize = { columns: 80, rows: 40 };
		term.resize(80, 40);
		term.render();
		expect(modelState.list.scrollPinned).toBe(false);
		expect(modelState.list.scrollOffset).toBe(0);
		termSize = { columns: 80, rows: 24 };
		term.resize(80, 24);
		term.render();
		expect(modelState.list.scrollPinned).toBe(false);
		expect(listLines(bar80x24.col).some(line => line.includes("Skills (24)"))).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(false);

		// 3b. Direct handleWheel when rows.length <= visible (without re-render) clears stale scrollPinned and scrollOffset.
		modelState.list.scrollTo(10, 15);
		expect(modelState.list.scrollPinned).toBe(true);
		modelState.list.handleWheel(-1, 32);
		expect(modelState.list.scrollPinned).toBe(false);
		expect(modelState.list.scrollOffset).toBe(0);

		// 3c. Resize tall + wheel up at first item -> shrink back: old pinned offset stays cleared.
		term.mouse({ action: "press", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: bar80x24.end, col: bar80x24.col, mods: [] });
		term.render();
		expect(modelState.list.scrollPinned).toBe(true);
		termSize = { columns: 80, rows: 40 };
		term.resize(80, 40);
		term.render();
		term.mouse({ action: "press", button: "wheel-up", row: bar80x24.first, col: 6, mods: [] });
		term.render();
		expect(modelState.list.scrollPinned).toBe(false);
		termSize = { columns: 80, rows: 24 };
		term.resize(80, 24);
		term.render();
		expect(listLines(bar80x24.col).some(line => line.includes("Skills (24)"))).toBe(true);
		expect(listLines(bar80x24.col).some(line => line.includes("skill-23"))).toBe(false);

		// 4. Shrink terminal from 80x24 (maxVisible=16) to 90x16 (listVisible=8), click skill-23 at bottom, wheel up,
		//    and double-click an upper-viewport entry (skill-17) to toggle it without viewport jumping.
		expect(modelState.list.maxVisible).toBe(32);
		term.mouse({ action: "move", button: "none", row: bar80x24.first, col: 6, mods: [] });
		term.render();
		expect(modelState.list.maxVisible).toBe(16);
		termSize = { columns: 90, rows: 16 };
		term.resize(90, 16);
		term.render();
		const bar90x16 = locateBar();
		term.mouse({ action: "press", button: "left", row: bar90x16.end, col: bar90x16.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: bar90x16.end, col: bar90x16.col, mods: [] });
		term.render();
		expect(modelState.list.maxVisible).toBe(8);
		const row23Shrunk = listLines(bar90x16.col).findIndex(line => line.includes("skill-23"));
		expect(row23Shrunk).toBe(bar90x16.end);
		term.mouse({ action: "press", button: "left", row: row23Shrunk, col: bar90x16.col - 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: row23Shrunk, col: bar90x16.col - 4, mods: [] });
		term.render();
		expect(modelState.list.selected).toBe(24);
		expect(modelState.list.scrollOffset).toBe(17);
		expect(modelState.list.scrollPinned).toBe(false);

		term.mouse({ action: "press", button: "wheel-up", row: bar90x16.first + 1, col: 6, mods: [] });
		term.render();
		expect(modelState.list.selected).toBe(23);
		expect(modelState.list.scrollOffset).toBe(17);
		expect(modelState.list.windowStart(8)).toBe(17);
		expect(listLines(bar90x16.col).some(line => line.includes("skill-23"))).toBe(true);

		// Double-click skill-17 near the top of the shrunk viewport: both select and toggle keep windowStart(8) === 17 and skill-23 visible.
		const row17 = listLines(bar90x16.col).findIndex(line => line.includes("skill-17"));
		expect(row17).toBe(bar90x16.first + 1);
		term.mouse({ action: "press", button: "left", row: row17, col: bar90x16.col - 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: row17, col: bar90x16.col - 4, mods: [] });
		term.render();
		expect(modelState.list.selected).toBe(18);
		expect(modelState.list.windowStart(8)).toBe(17);
		expect(listLines(bar90x16.col).findIndex(line => line.includes("skill-17"))).toBe(row17);

		term.mouse({ action: "press", button: "left", row: row17, col: bar90x16.col - 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: row17, col: bar90x16.col - 4, mods: [] });
		await Promise.resolve();
		await Promise.resolve();
		term.render();
		expect(disabled).toContain("skill:skill-17");
		expect(modelState.list.maxVisible).toBe(8);
		expect(modelState.list.windowStart(8)).toBe(17);
		expect(listLines(bar90x16.col).findIndex(line => line.includes("skill-17"))).toBe(row17);
		expect(listLines(bar90x16.col).some(line => line.includes("skill-23"))).toBe(true);

		// 4b. ExtensionListModel.scrollTo triggers rev() even when transitioning unpinned -> pinned at same scrollOffset.
		modelState.list.scrollPinned = false;
		modelState.list.scrollOffset = 10;
		const revBefore = modelState.list.rev.peek();
		modelState.list.scrollTo(10, 8);
		expect(modelState.list.scrollPinned).toBe(true);
		expect(modelState.list.scrollOffset).toBe(10);
		expect(modelState.list.rev.peek()).toBeGreaterThan(revBefore);

		// 5. Fullscreen ExtensionDashboard clears hovered row and selectedBg highlight on terminal focus loss.
		const hoverRow = bar90x16.first + 1;
		term.mouse({ action: "move", button: "none", row: hoverRow, col: bar90x16.col - 4, mods: [] });
		term.render();
		expect(modelState.list.hovered).not.toBeNull();
		expect(term.rows()[hoverRow]).toContain(selectedBgSgr);
		term.backend.dispatch({ type: "focus", focused: false });
		term.render();
		expect(modelState.list.hovered).toBeNull();
		expect(modelState.hoverTab).toBeNull();
		expect(term.rows()[hoverRow]).not.toContain(selectedBgSgr);
	});

	test("HistorySearch, TreeSelector, OAuthSelector, PluginSelector, and SelectField support hover and scrollbar drag", () => {
		setCurrentTheme(theme);

		// 1. HistorySearch (omp.history): hover, scrollbar drag, and width=4 non-negative hit widths.
		const historyEntries: HistorySearchEntry[] = Array.from({ length: 20 }, (_, i) => ({
			id: i + 1,
			prompt: `history prompt ${String(i).padStart(2, "0")}`,
			created_at: 1_800_000_000 - i * 60,
		}));
		const historySource: HistorySource = {
			searchSteps: (_q, limit) => ({
				next: () => ({ done: true, value: historyEntries.slice(0, limit) }),
			}),
			getRecent: limit => historyEntries.slice(0, limit),
			delete: () => {},
		};
		const histTerm = createTestTerminal(
			() => ({
				layer: <HistorySearch source={historySource} onSelect={() => {}} onCancel={() => {}} />,
			}),
			{ columns: 70, rows: 18, theme },
		);
		terminals.push(histTerm);
		histTerm.render();
		const h0 = histTerm.screen().findIndex(line => line.includes("history prompt 00"));
		const h1 = histTerm.screen().findIndex(line => line.includes("history prompt 01"));
		expect(h0).toBeGreaterThan(-1);
		histTerm.mouse({ action: "move", button: "none", row: h1, col: 6, mods: [] });
		histTerm.render();
		expect(histTerm.rows()[h1]).toContain(selectedBgSgr);
		const hBarCol = histTerm.screen()[h0]!.indexOf("█");
		let hBarEnd = h0;
		while (hBarEnd + 1 < histTerm.screen().length && /[█│]/.test(histTerm.screen()[hBarEnd + 1]![hBarCol] ?? ""))
			hBarEnd++;
		histTerm.mouse({ action: "press", button: "left", row: h0, col: hBarCol, mods: [] });
		histTerm.mouse({ action: "drag", button: "left", row: hBarEnd, col: 4, mods: [] });
		histTerm.mouse({ action: "release", button: "left", row: hBarEnd, col: 4, mods: [] });
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("history prompt 19"))).toBe(true);
		const narrowHist = createRoot(
			() => (<HistorySearch source={historySource} onSelect={() => {}} onCancel={() => {}} />) as UiNode,
		);
		for (const hit of renderBlock(narrowHist, 4, { env: staticEnvironment(theme, { now: 0 }) }).hits ?? []) {
			expect(hit.width).toBeGreaterThanOrEqual(0);
		}

		// 2. TreeSelector (omp.tree): hover and scrollbar drag.
		const nodes: TreeSelectorNode[] = Array.from({ length: 24 }, (_, i) => {
			const entry: SessionMessageEntry = {
				type: "message",
				id: `t-${i}`,
				parentId: i === 0 ? null : `t-${i - 1}`,
				timestamp: "2026-01-01T00:00:00Z",
				message: { role: "user", content: `tree message ${String(i).padStart(2, "0")}`, timestamp: i + 1 },
			};
			return { entry, children: [] };
		});
		for (let i = 1; i < nodes.length; i++) nodes[i - 1]!.children.push(nodes[i]!);
		let treeLayer!: UiNode;
		const treeTerm = createTestTerminal(
			() => {
				treeLayer = (
					<TreeSelector
						roots={[nodes[0]!]}
						currentLeafId="t-23"
						terminalHeight={18}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				) as UiNode;
				return { layer: treeLayer };
			},
			{ columns: 80, rows: 18, theme },
		);
		terminals.push(treeTerm);
		treeTerm.render();
		const tTail = treeTerm.screen().findIndex(line => line.includes("tree message 23"));
		const tPrev = treeTerm.screen().findIndex(line => line.includes("tree message 22"));
		expect(tTail).toBeGreaterThan(-1);
		treeTerm.mouse({ action: "move", button: "none", row: tPrev, col: 10, mods: [] });
		treeTerm.render();
		expect(treeTerm.rows()[tPrev]).toContain(selectedBgSgr);
		const tBarCol = treeTerm.screen()[tTail]!.lastIndexOf("█");
		let tBarTop = tTail;
		while (tBarTop > 0 && /[█│]/.test(treeTerm.screen()[tBarTop - 1]![tBarCol] ?? "")) tBarTop--;
		treeTerm.mouse({ action: "press", button: "left", row: tTail, col: tBarCol, mods: [] });
		treeTerm.mouse({ action: "drag", button: "left", row: tBarTop, col: 4, mods: [] });
		treeTerm.mouse({ action: "release", button: "left", row: tBarTop, col: 4, mods: [] });
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(false);

		// Keyboard Up then Down round-trip after pinning to top must retire the pin and never teleport back to tree message 00.
		treeTerm.focus(treeLayer.children()[0]!);
		treeTerm.press("up");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 22"))).toBe(true);
		treeTerm.press("down");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(false);

		// 3. OAuthSelector (omp.oauth): hover, scrollbar drag, and width=4 non-negative hit widths.
		const oauthAuth: OAuthSelectorAuthSource = {
			credentials: { has: () => false },
			keys: { source: () => undefined },
		};
		const oauthTerm = createTestTerminal(
			() => ({
				layer: (
					<OAuthSelector
						mode="login"
						auth={oauthAuth}
						maxHeight={() => 9}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				),
			}),
			{ columns: 60, rows: 14, theme },
		);
		terminals.push(oauthTerm);
		oauthTerm.render();
		const oauthTop = oauthTerm.screen().findIndex(line => line.includes("█"));
		expect(oauthTop).toBeGreaterThan(-1);
		const oauthBarCol = oauthTerm.screen()[oauthTop]!.lastIndexOf("█");
		let oauthBarEnd = oauthTop;
		while (
			oauthBarEnd + 1 < oauthTerm.screen().length &&
			/[█│]/.test(oauthTerm.screen()[oauthBarEnd + 1]![oauthBarCol] ?? "")
		)
			oauthBarEnd++;
		const firstLineBefore = oauthTerm.screen()[oauthTop]!;
		oauthTerm.mouse({ action: "move", button: "none", row: oauthTop + 1, col: 6, mods: [] });
		oauthTerm.render();
		expect(oauthTerm.rows()[oauthTop + 1]).toContain(selectedBgSgr);
		oauthTerm.mouse({ action: "press", button: "left", row: oauthTop, col: oauthBarCol, mods: [] });
		oauthTerm.mouse({ action: "drag", button: "left", row: oauthBarEnd, col: 4, mods: [] });
		oauthTerm.mouse({ action: "release", button: "left", row: oauthBarEnd, col: 4, mods: [] });
		oauthTerm.render();
		expect(oauthTerm.screen()[oauthTop]).not.toBe(firstLineBefore);
		const narrowOAuth = createRoot(
			() =>
				(
					<OAuthSelector
						mode="login"
						auth={oauthAuth}
						maxHeight={() => 9}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				) as UiNode,
		);
		for (const hit of renderBlock(narrowOAuth, 4, { env: staticEnvironment(theme, { now: 0 }) }).hits ?? []) {
			expect(hit.width).toBeGreaterThanOrEqual(0);
		}

		// 4. PluginSelector (plugins): hover and scrollbar drag.
		const plugins: PluginItem[] = Array.from({ length: 28 }, (_, i) => ({
			plugin: { name: `plug-${String(i).padStart(2, "0")}`, version: "1.0.0" },
			marketplace: "omp",
		}));
		const plugTerm = createTestTerminal(
			() => ({
				layer: (
					<PluginSelector
						marketplaceCount={1}
						plugins={plugins}
						installedIds={new Set()}
						callbacks={{ onSelect: () => {}, onCancel: () => {} }}
					/>
				),
			}),
			{ columns: 70, rows: 26, theme },
		);
		terminals.push(plugTerm);
		plugTerm.render();
		const p0 = plugTerm.screen().findIndex(line => line.includes("plug-00"));
		const p1 = plugTerm.screen().findIndex(line => line.includes("plug-01"));
		expect(p0).toBeGreaterThan(-1);
		plugTerm.mouse({ action: "move", button: "none", row: p1, col: 8, mods: [] });
		plugTerm.render();
		expect(plugTerm.rows()[p1]).toContain(selectedBgSgr);
		const pBarCol = plugTerm.screen()[p0]!.lastIndexOf("█");
		let pBarEnd = p0;
		while (pBarEnd + 1 < plugTerm.screen().length && /[█│]/.test(plugTerm.screen()[pBarEnd + 1]![pBarCol] ?? ""))
			pBarEnd++;
		plugTerm.mouse({ action: "press", button: "left", row: p0, col: pBarCol, mods: [] });
		plugTerm.mouse({ action: "drag", button: "left", row: pBarEnd, col: 6, mods: [] });
		plugTerm.mouse({ action: "release", button: "left", row: pBarEnd, col: 6, mods: [] });
		plugTerm.render();
		expect(plugTerm.screen().some(line => line.includes("plug-27"))).toBe(true);

		// 5. SelectField (omp.form.select): hover and scrollbar drag.
		const formModel = new SelectFieldModel({
			items: Array.from({ length: 18 }, (_, i) => ({
				value: `f${String(i).padStart(2, "0")}`,
				label: `Field Option ${String(i).padStart(2, "0")}`,
			})),
			maxVisible: 6,
		});
		const formTerm = createTestTerminal(
			() => ({
				layer: <SelectField label="Choose Option" model={formModel} />,
			}),
			{ columns: 60, rows: 14, theme },
		);
		terminals.push(formTerm);
		formTerm.render();
		const f0 = formTerm.screen().findIndex(line => line.includes("Field Option 00"));
		const f1 = formTerm.screen().findIndex(line => line.includes("Field Option 01"));
		expect(f0).toBeGreaterThan(-1);
		formTerm.mouse({ action: "move", button: "none", row: f1, col: 6, mods: [] });
		formTerm.render();
		expect(formTerm.rows()[f1]).toContain(selectedBgSgr);
		const fBarCol = formTerm.screen()[f0]!.lastIndexOf("█");
		let fBarEnd = f0;
		while (fBarEnd + 1 < formTerm.screen().length && /[█│]/.test(formTerm.screen()[fBarEnd + 1]![fBarCol] ?? ""))
			fBarEnd++;
		formTerm.mouse({ action: "press", button: "left", row: f0, col: fBarCol, mods: [] });
		formTerm.mouse({ action: "drag", button: "left", row: fBarEnd, col: 4, mods: [] });
		formTerm.mouse({ action: "release", button: "left", row: fBarEnd, col: 4, mods: [] });
		formTerm.render();
		expect(formTerm.screen().some(line => line.includes("Field Option 17"))).toBe(true);
	});

	test("HistorySearch, TreeSelector, OAuthSelector, PluginSelector, and SelectField retire scroll pins on query and filter changes", () => {
		setCurrentTheme(theme);

		// 1. HistorySearch: 100 recent entries -> drag to bottom -> query "git" returns 100 entries with identical first item.
		const topEntry: HistorySearchEntry = { id: 1000, prompt: "git status", created_at: 1_800_000_000 };
		const recentEntries: HistorySearchEntry[] = [
			topEntry,
			...Array.from({ length: 99 }, (_, i) => ({
				id: 999 - i,
				prompt: `echo recent ${String(i + 1).padStart(2, "0")}`,
				created_at: 1_800_000_000 - (i + 1) * 60,
			})),
		];
		const gitEntries: HistorySearchEntry[] = [
			topEntry,
			...Array.from({ length: 99 }, (_, i) => ({
				id: 2000 - i,
				prompt: `git commit fix ${String(i + 1).padStart(2, "0")}`,
				created_at: 1_799_000_000 - (i + 1) * 60,
			})),
		];
		const historySource: HistorySource = {
			searchSteps: (q, limit) => ({
				next: () => ({
					done: true,
					value: q.includes("git") ? gitEntries.slice(0, limit) : recentEntries.slice(0, limit),
				}),
			}),
			getRecent: limit => recentEntries.slice(0, limit),
			delete: () => {},
		};
		let histLayer!: UiNode;
		const histTerm = createTestTerminal(
			() => {
				histLayer = (<HistorySearch source={historySource} onSelect={() => {}} onCancel={() => {}} />) as UiNode;
				return { layer: histLayer };
			},
			{ columns: 76, rows: 18, theme },
		);
		terminals.push(histTerm);
		histTerm.focus(histLayer.children()[0]!);
		histTerm.render();

		const h0 = histTerm.screen().findIndex(line => line.includes("git status"));
		expect(h0).toBeGreaterThan(-1);
		const hBarCol = histTerm.screen()[h0]!.indexOf("█");
		let hBarEnd = h0;
		while (hBarEnd + 1 < histTerm.screen().length && /[█│]/.test(histTerm.screen()[hBarEnd + 1]![hBarCol] ?? ""))
			hBarEnd++;
		histTerm.mouse({ action: "press", button: "left", row: h0, col: hBarCol, mods: [] });
		histTerm.mouse({ action: "drag", button: "left", row: hBarEnd, col: 4, mods: [] });
		histTerm.mouse({ action: "release", button: "left", row: hBarEnd, col: 4, mods: [] });
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("echo recent 99"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("git status"))).toBe(false);

		histTerm.type("git");
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("git status"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("git commit fix 01"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("git commit fix 99"))).toBe(false);

		// Wheel down must advance selection to the second result rather than panning the retired pin.
		histTerm.mouse({ action: "press", button: "wheel-down", row: h0 + 1, col: 6, mods: [] });
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("git status"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("❯") && line.includes("git commit fix 01"))).toBe(true);

		// 2. TreeSelector: query change and filterLabel change with identical count (24) and selected entry (t-23).
		const nodes: TreeSelectorNode[] = Array.from({ length: 24 }, (_, i) => {
			const entry: SessionMessageEntry = {
				type: "message",
				id: `t-${i}`,
				parentId: i === 0 ? null : `t-${i - 1}`,
				timestamp: "2026-01-01T00:00:00Z",
				message: { role: "user", content: `tree message ${String(i).padStart(2, "0")}`, timestamp: i + 1 },
			};
			return { entry, children: [] };
		});
		for (let i = 1; i < nodes.length; i++) nodes[i - 1]!.children.push(nodes[i]!);
		let treeLayer!: UiNode;
		const treeTerm = createTestTerminal(
			() => {
				treeLayer = (
					<TreeSelector
						roots={[nodes[0]!]}
						currentLeafId="t-23"
						terminalHeight={18}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				) as UiNode;
				return { layer: treeLayer };
			},
			{ columns: 80, rows: 18, theme },
		);
		terminals.push(treeTerm);
		treeTerm.focus(treeLayer.children()[0]!);
		treeTerm.render();

		const tTail = treeTerm.screen().findIndex(line => line.includes("tree message 23"));
		expect(tTail).toBeGreaterThan(-1);
		const tBarCol = treeTerm.screen()[tTail]!.lastIndexOf("█");
		let tBarTop = tTail;
		while (tBarTop > 0 && /[█│]/.test(treeTerm.screen()[tBarTop - 1]![tBarCol] ?? "")) tBarTop--;

		// 2a. Pin to top, then type "tree" (still 24 matches, t-23 selected) -> unpins and wheel-up selects t-22.
		treeTerm.mouse({ action: "press", button: "left", row: tTail, col: tBarCol, mods: [] });
		treeTerm.mouse({ action: "drag", button: "left", row: tBarTop, col: 4, mods: [] });
		treeTerm.mouse({ action: "release", button: "left", row: tBarTop, col: 4, mods: [] });
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(false);

		treeTerm.type("tree");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(false);

		treeTerm.mouse({ action: "press", button: "wheel-up", row: tTail - 1, col: 10, mods: [] });
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("›") && line.includes("tree message 22"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(true);

		// 2b. Clear search, re-select t-23, pin to top, then switch filter via Alt+A (default -> [all]) with identical count/selection.
		treeTerm.press("escape");
		treeTerm.press("down");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("›") && line.includes("tree message 23"))).toBe(true);

		treeTerm.mouse({ action: "press", button: "left", row: tTail, col: tBarCol, mods: [] });
		treeTerm.mouse({ action: "drag", button: "left", row: tBarTop, col: 4, mods: [] });
		treeTerm.mouse({ action: "release", button: "left", row: tBarTop, col: 4, mods: [] });
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(false);

		treeTerm.press("alt+a");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("[all]"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(false);

		// Switching back to default filter must not revive the retired pin, and wheel-up must select t-22.
		treeTerm.press("alt+d");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 00"))).toBe(false);

		treeTerm.mouse({ action: "press", button: "wheel-up", row: tTail - 1, col: 10, mods: [] });
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("›") && line.includes("tree message 22"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree message 23"))).toBe(true);

		// 3. PluginSelector: query "plug" matches all 28 plugins with plug-00 still selected -> unpins and wheel advances selection.
		const plugins: PluginItem[] = Array.from({ length: 28 }, (_, i) => ({
			plugin: { name: `plug-${String(i).padStart(2, "0")}`, version: "1.0.0" },
			marketplace: "omp",
		}));
		let plugLayer!: UiNode;
		const plugTerm = createTestTerminal(
			() => {
				plugLayer = (
					<PluginSelector
						marketplaceCount={1}
						plugins={plugins}
						installedIds={new Set()}
						callbacks={{ onSelect: () => {}, onCancel: () => {} }}
					/>
				) as UiNode;
				return { layer: plugLayer };
			},
			{ columns: 70, rows: 26, theme },
		);
		terminals.push(plugTerm);
		plugTerm.focus(plugLayer.children()[0]!.children()[0]!);
		plugTerm.render();

		const p0 = plugTerm.screen().findIndex(line => line.includes("plug-00"));
		expect(p0).toBeGreaterThan(-1);
		const pBarCol = plugTerm.screen()[p0]!.lastIndexOf("█");
		let pBarEnd = p0;
		while (pBarEnd + 1 < plugTerm.screen().length && /[█│]/.test(plugTerm.screen()[pBarEnd + 1]![pBarCol] ?? ""))
			pBarEnd++;
		plugTerm.mouse({ action: "press", button: "left", row: p0, col: pBarCol, mods: [] });
		plugTerm.mouse({ action: "drag", button: "left", row: pBarEnd, col: 6, mods: [] });
		plugTerm.mouse({ action: "release", button: "left", row: pBarEnd, col: 6, mods: [] });
		plugTerm.render();
		expect(plugTerm.screen().some(line => line.includes("plug-27"))).toBe(true);
		expect(plugTerm.screen().some(line => line.includes("plug-00"))).toBe(false);

		plugTerm.type("plug");
		plugTerm.render();
		expect(plugTerm.screen().some(line => line.includes("plug-00"))).toBe(true);
		expect(plugTerm.screen().some(line => line.includes("plug-27"))).toBe(false);

		plugTerm.mouse({ action: "press", button: "wheel-down", row: p0 + 1, col: 8, mods: [] });
		plugTerm.render();
		expect(plugTerm.screen().some(line => line.includes("plug-00"))).toBe(true);
		expect(plugTerm.screen().some(line => line.includes("❯") && line.includes("plug-01"))).toBe(true);

		// 4. SelectField: query "Field" matches all 18 options with f00 still selected -> unpins and wheel advances selection.
		const formModel = new SelectFieldModel({
			items: Array.from({ length: 18 }, (_, i) => ({
				value: `f${String(i).padStart(2, "0")}`,
				label: `Field Option ${String(i).padStart(2, "0")}`,
			})),
			maxVisible: 6,
		});
		let formLayer!: UiNode;
		const formTerm = createTestTerminal(
			() => {
				formLayer = (<SelectField label="Choose Option" model={formModel} />) as UiNode;
				return { layer: formLayer };
			},
			{ columns: 60, rows: 14, theme },
		);
		terminals.push(formTerm);
		formTerm.focus(formLayer);
		formTerm.render();

		const f0 = formTerm.screen().findIndex(line => line.includes("Field Option 00"));
		expect(f0).toBeGreaterThan(-1);
		const fBarCol = formTerm.screen()[f0]!.lastIndexOf("█");
		let fBarEnd = f0;
		while (fBarEnd + 1 < formTerm.screen().length && /[█│]/.test(formTerm.screen()[fBarEnd + 1]![fBarCol] ?? ""))
			fBarEnd++;
		formTerm.mouse({ action: "press", button: "left", row: f0, col: fBarCol, mods: [] });
		formTerm.mouse({ action: "drag", button: "left", row: fBarEnd, col: 4, mods: [] });
		formTerm.mouse({ action: "release", button: "left", row: fBarEnd, col: 4, mods: [] });
		formTerm.render();
		expect(formTerm.screen().some(line => line.includes("Field Option 17"))).toBe(true);
		expect(formTerm.screen().some(line => line.includes("Field Option 00"))).toBe(false);

		formTerm.type("Field");
		formTerm.render();
		expect(formTerm.screen().some(line => line.includes("Field Option 00"))).toBe(true);
		expect(formTerm.screen().some(line => line.includes("Field Option 17"))).toBe(false);

		formTerm.mouse({ action: "press", button: "wheel-down", row: f0 + 1, col: 6, mods: [] });
		formTerm.render();
		expect(formModel.selected()).toBe("f01");
		expect(formTerm.screen().some(line => line.includes("Field Option 00"))).toBe(true);

		// 5. OAuthSelector: query "prov" matches all 16 providers with prov-00 still selected -> unpins and wheel advances selection.
		const oauthProviders: OAuthProviderInfo[] = Array.from({ length: 16 }, (_, i) => ({
			id: `prov-${String(i).padStart(2, "0")}`,
			name: `Provider ${String(i).padStart(2, "0")}`,
			available: true,
		}));
		const oauthAuth: OAuthSelectorAuthSource = {
			credentials: { has: () => false },
			keys: { source: () => undefined },
		};
		let oauthLayer!: UiNode;
		const oauthTerm = createTestTerminal(
			() => {
				oauthLayer = (
					<OAuthSelector
						mode="login"
						auth={oauthAuth}
						providers={oauthProviders}
						maxHeight={() => 9}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				) as UiNode;
				return { layer: oauthLayer };
			},
			{ columns: 60, rows: 14, theme },
		);
		terminals.push(oauthTerm);
		oauthTerm.focus(oauthLayer.children()[0]!);
		oauthTerm.render();

		const o0 = oauthTerm.screen().findIndex(line => line.includes("Provider 00"));
		expect(o0).toBeGreaterThan(-1);
		const oBarCol = oauthTerm.screen()[o0]!.lastIndexOf("█");
		let oBarEnd = o0;
		while (oBarEnd + 1 < oauthTerm.screen().length && /[█│]/.test(oauthTerm.screen()[oBarEnd + 1]![oBarCol] ?? ""))
			oBarEnd++;
		oauthTerm.mouse({ action: "press", button: "left", row: o0, col: oBarCol, mods: [] });
		oauthTerm.mouse({ action: "drag", button: "left", row: oBarEnd, col: 4, mods: [] });
		oauthTerm.mouse({ action: "release", button: "left", row: oBarEnd, col: 4, mods: [] });
		oauthTerm.render();
		expect(oauthTerm.screen().some(line => line.includes("Provider 15"))).toBe(true);
		expect(oauthTerm.screen().some(line => line.includes("Provider 00"))).toBe(false);

		oauthTerm.type("prov");
		oauthTerm.render();
		expect(oauthTerm.screen().some(line => line.includes("Provider 00"))).toBe(true);
		expect(oauthTerm.screen().some(line => line.includes("Provider 15"))).toBe(false);

		oauthTerm.mouse({ action: "press", button: "wheel-down", row: o0 + 1, col: 6, mods: [] });
		oauthTerm.render();
		expect(oauthTerm.screen().some(line => line.includes("Provider 00"))).toBe(true);
		expect(oauthTerm.screen().some(line => line.includes("❯") && line.includes("Provider 01"))).toBe(true);
	});

	test("SelectSheet overflows with clickable/draggable scrollbar and picks revealed option", () => {
		const picked: string[] = [];
		const items = Array.from({ length: 20 }, (_, i) => ({
			id: `opt-${String(i).padStart(2, "0")}`,
			label: `Choice ${String(i).padStart(2, "0")}`,
		}));
		const term = createTestTerminal(
			() => ({
				layer: (
					<SelectSheet
						title="Pick One"
						items={items}
						term={{ maxRows: 6 }}
						onPick={id => picked.push(id)}
						onCancel={() => {}}
					/>
				),
			}),
			{ columns: 60, rows: 14, theme },
		);
		terminals.push(term);
		term.render();

		const initial = term.screen();
		const topRow = initial.findIndex(line => line.includes("Choice 00"));
		expect(topRow).toBeGreaterThan(-1);
		const barCol = initial[topRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		term.mouse({ action: "press", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: topRow + 5, col: barCol, mods: [] });
		term.render();
		const row19 = term.screen().findIndex(line => line.includes("Choice 19"));
		expect(row19).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: row19, col: 6, mods: [] });
		term.mouse({ action: "press", button: "left", row: row19, col: 6, mods: [] });
		expect(picked).toEqual(["opt-19"]);
	});

	test("SessionSelector height round-trip and TreeSelector width round-trip keep scrollbar meta exact and retire stale pins", () => {
		setCurrentTheme(theme);
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		// 1. SessionSelector 80x16 -> 80x44 (all 14 fit, no scrollbar) -> 80x16 (unpinned cache hit & pinned retirement).
		const sessions = Array.from({ length: 14 }, (_, i) =>
			sessionEntry(
				`s-${String(i).padStart(2, "0")}`,
				`Session Title ${String(i).padStart(2, "0")}`,
				`2026-01-${String(28 - i).padStart(2, "0")}T12:00:00Z`,
			),
		);
		const sessionPicker = mountSessionSelector({ sessions, terminalRows: 40 }, { columns: 80, rows: 16 });
		terminals.push(sessionPicker.term);
		sessionPicker.term.render();

		const bar16 = locateBar(sessionPicker.term.screen());
		expect(bar16).not.toBeNull();

		// 1a. Unpinned 80x16 -> 80x44 -> 80x16: scrollbar remains active via Hit.meta and clicks to bottom.
		sessionPicker.term.resize(80, 44);
		sessionPicker.term.render();
		expect(locateBar(sessionPicker.term.screen())).toBeNull();
		sessionPicker.term.resize(80, 16);
		sessionPicker.term.render();
		sessionPicker.term.mouse({ action: "press", button: "left", row: bar16!.end, col: bar16!.col, mods: [] });
		sessionPicker.term.mouse({ action: "release", button: "left", row: bar16!.end, col: bar16!.col, mods: [] });
		sessionPicker.term.render();
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(true);
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 00"))).toBe(false);

		// 1b. Pinned at 80x16 -> 80x44 (retires pin reactively) -> 80x16: Session Title 00 returns, 13 does not resurrect.
		sessionPicker.term.resize(80, 44);
		sessionPicker.term.render();
		expect(locateBar(sessionPicker.term.screen())).toBeNull();
		sessionPicker.term.resize(80, 16);
		sessionPicker.term.render();
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 00"))).toBe(true);
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(false);

		// 1c. Second cycle from warm 80x44 cache also retires a fresh pin and keeps top-click responsive.
		sessionPicker.term.mouse({ action: "press", button: "left", row: bar16!.end, col: bar16!.col, mods: [] });
		sessionPicker.term.mouse({ action: "release", button: "left", row: bar16!.end, col: bar16!.col, mods: [] });
		sessionPicker.term.render();
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(true);
		sessionPicker.term.resize(80, 44);
		sessionPicker.term.render();
		sessionPicker.term.resize(80, 16);
		sessionPicker.term.render();
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 00"))).toBe(true);
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(false);

		// 2. TreeSelector width round-trip 30x18 -> 120x18 -> 30x18 (two-overflow geometry accuracy & pin retirement).
		const nodes: TreeSelectorNode[] = Array.from({ length: 12 }, (_, i) => {
			const entry: SessionMessageEntry = {
				type: "message",
				id: `t-${i}`,
				parentId: i === 0 ? null : `t-${i - 1}`,
				timestamp: "2026-01-01T00:00:00Z",
				message: { role: "user", content: `tree item ${String(i).padStart(2, "0")}`, timestamp: i + 1 },
			};
			return { entry, children: [] };
		});
		for (let i = 1; i < nodes.length; i++) nodes[i - 1]!.children.push(nodes[i]!);

		// 2a. Two-overflow width round-trip 48x22 (short bar) -> 120x22 (tall bar) -> 48x22 (cache hit):
		//     clicking bottom of the narrow bar reaches tree item 11 (exact narrow geometry, not 120x22's).
		const treeTerm = createTestTerminal(
			() => ({
				layer: (
					<TreeSelector
						roots={[nodes[0]!]}
						currentLeafId="t-0"
						terminalHeight={22}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				),
			}),
			{ columns: 48, rows: 22, theme },
		);
		terminals.push(treeTerm);
		treeTerm.render();
		const treeBar48 = locateBar(treeTerm.screen());
		expect(treeBar48).not.toBeNull();
		expect(treeBar48!.end).toBeGreaterThan(treeBar48!.first);
		treeTerm.resize(120, 22);
		treeTerm.render();
		const treeBar120 = locateBar(treeTerm.screen());
		expect(treeBar120).not.toBeNull();
		expect(treeBar120!.end - treeBar120!.first).toBeGreaterThan(treeBar48!.end - treeBar48!.first);
		treeTerm.resize(48, 22);
		treeTerm.render();
		treeTerm.mouse({ action: "press", button: "left", row: treeBar48!.end, col: treeBar48!.col, mods: [] });
		treeTerm.mouse({ action: "release", button: "left", row: treeBar48!.end, col: treeBar48!.col, mods: [] });
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree item 11"))).toBe(true);
		expect(treeTerm.screen().some(line => line.includes("tree item 00"))).toBe(false);

		// 2b. Overflow <-> no-overflow width round-trip 48x30 (overflow) -> 120x30 (all 12 fit, no bar) -> 48x30:
		//     scrollbar survives unpinned round-trip and pinned scroll retires reactively without resurrecting t-11.
		const treeOverflowTerm = createTestTerminal(
			() => ({
				layer: (
					<TreeSelector
						roots={[nodes[0]!]}
						currentLeafId="t-0"
						terminalHeight={30}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				),
			}),
			{ columns: 48, rows: 30, theme },
		);
		terminals.push(treeOverflowTerm);
		treeOverflowTerm.render();
		const narrowTreeBar = locateBar(treeOverflowTerm.screen());
		expect(narrowTreeBar).not.toBeNull();
		expect(narrowTreeBar!.end).toBeGreaterThan(narrowTreeBar!.first);

		// Widen to 120x30 (all 12 entries fit, no scrollbar), narrow back to 48x30 (cache hit): clicking bottom reaches tree item 11.
		treeOverflowTerm.resize(120, 30);
		treeOverflowTerm.render();
		expect(locateBar(treeOverflowTerm.screen())).toBeNull();
		treeOverflowTerm.resize(48, 30);
		treeOverflowTerm.render();
		treeOverflowTerm.mouse({
			action: "press",
			button: "left",
			row: narrowTreeBar!.end,
			col: narrowTreeBar!.col,
			mods: [],
		});
		treeOverflowTerm.mouse({
			action: "release",
			button: "left",
			row: narrowTreeBar!.end,
			col: narrowTreeBar!.col,
			mods: [],
		});
		treeOverflowTerm.render();
		expect(treeOverflowTerm.screen().some(line => line.includes("tree item 11"))).toBe(true);
		expect(treeOverflowTerm.screen().some(line => line.includes("tree item 00"))).toBe(false);

		// Widen to 120x30 while pinned -> retires pin reactively -> narrow back to 48x30: tree item 00 returns, 11 does not resurrect.
		treeOverflowTerm.resize(120, 30);
		treeOverflowTerm.render();
		expect(locateBar(treeOverflowTerm.screen())).toBeNull();
		treeOverflowTerm.resize(48, 30);
		treeOverflowTerm.render();
		expect(treeOverflowTerm.screen().some(line => line.includes("tree item 00"))).toBe(true);
		expect(treeOverflowTerm.screen().some(line => line.includes("tree item 11"))).toBe(false);
	});

	test("SessionSelector and TreeSelector unpin manual scroll on boundary navigation keys consumed by onKey", () => {
		setCurrentTheme(theme);
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		// 1. SessionSelector (/resume): boundary keys at first item (Up, Home, PageUp) and last item (Down, End, PageDown).
		const sessions = Array.from({ length: 14 }, (_, i) =>
			sessionEntry(
				`s-${String(i).padStart(2, "0")}`,
				`Session Title ${String(i).padStart(2, "0")}`,
				`2026-01-${String(28 - i).padStart(2, "0")}T12:00:00Z`,
			),
		);
		const sessionPicker = mountSessionSelector({ sessions, terminalRows: 16 }, { columns: 80, rows: 16 });
		terminals.push(sessionPicker.term);
		sessionPicker.term.render();
		const sessionBar = locateBar(sessionPicker.term.screen());
		expect(sessionBar).not.toBeNull();

		const pinSessionTo = (row: number, shown: string, hidden: string) => {
			sessionPicker.term.mouse({ action: "press", button: "left", row, col: sessionBar!.col, mods: [] });
			sessionPicker.term.mouse({ action: "release", button: "left", row, col: sessionBar!.col, mods: [] });
			sessionPicker.term.render();
			expect(sessionPicker.term.screen().some(line => line.includes(shown))).toBe(true);
			expect(sessionPicker.term.screen().some(line => line.includes(hidden))).toBe(false);
		};

		for (const key of ["up", "home", "pageUp"]) {
			pinSessionTo(sessionBar!.end, "Session Title 13", "Session Title 00");
			sessionPicker.term.press(key);
			sessionPicker.term.render();
			expect(sessionPicker.term.screen().some(line => line.includes("Session Title 00"))).toBe(true);
			expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(false);
		}

		// Select last item via End, then verify Down, End, and PageDown at bottom boundary unpin from top.
		sessionPicker.term.press("end");
		sessionPicker.term.render();
		expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(true);
		for (const key of ["down", "end", "pageDown"]) {
			pinSessionTo(sessionBar!.first, "Session Title 00", "Session Title 13");
			sessionPicker.term.press(key);
			sessionPicker.term.render();
			expect(sessionPicker.term.screen().some(line => line.includes("Session Title 13"))).toBe(true);
			expect(sessionPicker.term.screen().some(line => line.includes("Session Title 00"))).toBe(false);
		}

		// 2. TreeSelector (/tree): boundary keys at first item (Home, PageUp, Left, Alt+Up) and last item (End, PageDown, Right, Alt+Down).
		const nodes: TreeSelectorNode[] = Array.from({ length: 12 }, (_, i) => {
			const entry: SessionMessageEntry = {
				type: "message",
				id: `t-${i}`,
				parentId: i === 0 ? null : `t-${i - 1}`,
				timestamp: "2026-01-01T00:00:00Z",
				message: { role: "user", content: `tree item ${String(i).padStart(2, "0")}`, timestamp: i + 1 },
			};
			return { entry, children: [] };
		});
		for (let i = 1; i < nodes.length; i++) nodes[i - 1]!.children.push(nodes[i]!);
		let treeLayer!: UiNode;
		const treeTerm = createTestTerminal(
			() => {
				treeLayer = (
					<TreeSelector
						roots={[nodes[0]!]}
						currentLeafId="t-0"
						terminalHeight={14}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				) as UiNode;
				return { layer: treeLayer };
			},
			{ columns: 80, rows: 14, theme },
		);
		terminals.push(treeTerm);
		treeTerm.focus(treeLayer.children()[0]!);
		treeTerm.render();
		const treeBar = locateBar(treeTerm.screen());
		expect(treeBar).not.toBeNull();

		const pinTreeTo = (row: number, shown: string, hidden: string) => {
			treeTerm.mouse({ action: "press", button: "left", row, col: treeBar!.col, mods: [] });
			treeTerm.mouse({ action: "release", button: "left", row, col: treeBar!.col, mods: [] });
			treeTerm.render();
			expect(treeTerm.screen().some(line => line.includes(shown))).toBe(true);
			expect(treeTerm.screen().some(line => line.includes(hidden))).toBe(false);
		};

		for (const key of ["home", "pageUp", "left", "alt+up"]) {
			pinTreeTo(treeBar!.end, "tree item 11", "tree item 00");
			treeTerm.press(key);
			treeTerm.render();
			expect(treeTerm.screen().some(line => line.includes("tree item 00"))).toBe(true);
			expect(treeTerm.screen().some(line => line.includes("tree item 11"))).toBe(false);
		}

		// Select last item via End, then verify End, PageDown, Right, and Alt+Down at bottom boundary unpin from top.
		treeTerm.press("end");
		treeTerm.render();
		expect(treeTerm.screen().some(line => line.includes("tree item 11"))).toBe(true);
		for (const key of ["end", "pageDown", "right", "alt+down"]) {
			pinTreeTo(treeBar!.first, "tree item 00", "tree item 11");
			treeTerm.press(key);
			treeTerm.render();
			expect(treeTerm.screen().some(line => line.includes("tree item 11"))).toBe(true);
			expect(treeTerm.screen().some(line => line.includes("tree item 00"))).toBe(false);
		}
	});

	test("SettingsWindow (/settings) preserves manual scroll pin on bare modifiers in list and choice editor and unpins on ctrl+j switch toggle", () => {
		setCurrentTheme(theme);
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		const baseHost = createSettingsHost();
		const values = new Map<string, unknown>();
		for (const entry of baseHost.entries) values.set(entry.path, entry.defaultValue);
		values.set("theme.dark", "theme-00");
		values.set("colorBlindMode", false);
		const settingsHost: SettingsHost = {
			entries: baseHost.entries,
			get: path => values.get(path),
			set: (path, value) => void values.set(path, value),
			unset: path => void values.set(path, baseHost.entries.find(entry => entry.path === path)?.defaultValue),
			normalizeProviderLimits: baseHost.normalizeProviderLimits,
			validateProviderLimits: baseHost.validateProviderLimits,
		};
		const availableThemes = Array.from({ length: 18 }, (_, i) => `theme-${String(i).padStart(2, "0")}`);
		const changed: { path: string; value: unknown }[] = [];
		let settingsNode!: UiNode;
		const term = createTestTerminal(
			() => {
				settingsNode = (
					<SettingsWindow
						context={{
							settings: settingsHost,
							availableThinkingLevels: [],
							availableThemes,
							providers: [],
						}}
						callbacks={{
							onChange: (path, value) => changed.push({ path, value }),
							onCancel: () => {},
						}}
					/>
				) as UiNode;
				return { layer: settingsNode };
			},
			{ columns: 80, rows: 18, theme },
		);
		terminals.push(term);
		term.focus(settingsNode);
		term.render();

		expect(term.screen().some(line => line.includes("❯") && line.includes("Dark Theme"))).toBe(true);
		const listBar = locateBar(term.screen());
		expect(listBar).not.toBeNull();

		// 1. Real SettingsWindow list mode: bare modifiers and unrecognized keys must preserve PREFS_SCROLL.
		term.mouse({ action: "press", button: "left", row: listBar!.end, col: listBar!.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: listBar!.end, col: listBar!.col, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Dark Theme"))).toBe(false);
		const pinnedBottomLine = term.screen()[listBar!.end]!;

		for (const key of ["shift", "ctrl", "alt", "super", "f1"]) {
			term.press(key);
			term.render();
			expect(term.screen().some(line => line.includes("Dark Theme"))).toBe(false);
			expect(term.screen()[listBar!.end]).toBe(pinnedBottomLine);
		}

		// 2. Real SettingsWindow open choice editor (Dark Theme): bare modifiers and unrecognized keys preserve PREFS_OPTION_SCROLL.
		term.press("enter");
		term.render();
		expect(term.screen().some(line => line.includes("theme-00"))).toBe(true);
		expect(term.screen().some(line => line.includes("theme-17"))).toBe(false);

		const optBar = locateBar(term.screen());
		expect(optBar).not.toBeNull();
		term.mouse({ action: "press", button: "left", row: optBar!.end, col: optBar!.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: optBar!.end, col: optBar!.col, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("theme-17"))).toBe(true);
		expect(term.screen().some(line => line.includes("theme-00"))).toBe(false);

		for (const key of ["shift", "ctrl", "alt", "super", "f1"]) {
			term.press(key);
			term.render();
			expect(term.screen().some(line => line.includes("theme-17"))).toBe(true);
			expect(term.screen().some(line => line.includes("theme-00"))).toBe(false);
		}
		term.press("home");
		term.render();
		expect(term.screen().some(line => line.includes("theme-00"))).toBe(true);
		expect(term.screen().some(line => line.includes("theme-17"))).toBe(false);

		term.press("escape");
		term.render();
		expect(term.screen().some(line => line.includes("❯") && line.includes("Dark Theme"))).toBe(true);

		// 3. Real SettingsWindow switch row (Color-Blind Mode): pinning list to bottom then pressing ctrl+j toggles and unpins immediately.
		for (let i = 0; i < 8; i++) {
			if (term.screen().some(line => line.includes("❯") && line.includes("Color-Blind Mode"))) break;
			term.press("down");
			term.render();
		}
		expect(
			term.screen().some(line => line.includes("❯") && line.includes("Color-Blind Mode") && line.includes("false")),
		).toBe(true);

		const switchListBar = locateBar(term.screen());
		expect(switchListBar).not.toBeNull();
		term.mouse({ action: "press", button: "left", row: switchListBar!.end, col: switchListBar!.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: switchListBar!.end, col: switchListBar!.col, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Color-Blind Mode"))).toBe(false);

		term.press("ctrl+j");
		term.render();
		expect(settingsHost.get("colorBlindMode")).toBe(true);
		expect(changed).toContainEqual({ path: "colorBlindMode", value: true });
		expect(
			term.screen().some(line => line.includes("❯") && line.includes("Color-Blind Mode") && line.includes("true")),
		).toBe(true);
	});

	test("SessionSelector (/resume) pinned wheel-down advances through mixed-height 1, 2, 2 sessions without backfilling to start 0", () => {
		setCurrentTheme(theme);
		// Searching "needle": session 0 matches only in its title (height 1), while sessions 1 and 2 match in body
		// excerpts (height 2 each). With rows=11 (budget=3), start=0 shows [0, 1]. Wheel-down to start=1 must show
		// [1] without backfilling 0, and a second wheel-down advances to [2].
		const sessions = [
			sessionEntry("s0", "Short needle 0", "2024-01-28T00:00:00Z", {
				firstMessage: "",
				allMessagesText: "",
			}),
			sessionEntry("s1", "Tall Session 1", "2024-01-27T00:00:00Z", {
				firstMessage: "first needle detail",
				allMessagesText: "first needle detail",
			}),
			sessionEntry("s2", "Tall Session 2", "2024-01-26T00:00:00Z", {
				firstMessage: "second needle detail",
				allMessagesText: "second needle detail",
			}),
		];
		const picker = mountSessionSelector({ sessions }, { columns: 70, rows: 11 });
		terminals.push(picker.term);
		picker.term.type("needle");
		picker.term.render();

		const screen0 = picker.term.screen();
		const s0Row = screen0.findIndex(line => line.includes("Short needle 0"));
		expect(s0Row).toBeGreaterThan(-1);
		expect(screen0.some(line => line.includes("Tall Session 1"))).toBe(true);
		expect(screen0.some(line => line.includes("Tall Session 2"))).toBe(false);
		const barCol = screen0[s0Row]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Drag scrollbar thumb down then back to top so the viewport is pinned at start=0.
		picker.term.mouse({ action: "press", button: "left", row: s0Row, col: barCol, mods: [] });
		picker.term.mouse({ action: "drag", button: "left", row: s0Row + 2, col: barCol, mods: [] });
		picker.term.mouse({ action: "drag", button: "left", row: s0Row, col: barCol, mods: [] });
		picker.term.mouse({ action: "release", button: "left", row: s0Row, col: barCol, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Short needle 0"))).toBe(true);

		// First wheel-down from pinned start=0 -> must advance to start=1 (Tall Session 1), NOT backfill Short needle 0!
		picker.term.mouse({ action: "press", button: "wheel-down", row: s0Row, col: 6, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Short needle 0"))).toBe(false);
		expect(picker.term.screen().some(line => line.includes("Tall Session 1"))).toBe(true);

		// Second wheel-down -> advances to start=2 (Tall Session 2).
		picker.term.mouse({ action: "press", button: "wheel-down", row: s0Row, col: 6, mods: [] });
		picker.term.render();
		expect(picker.term.screen().some(line => line.includes("Tall Session 2"))).toBe(true);
	});

	test("SelectField keeps first visible option in place after clicking it at the bottom so a second click confirms it", () => {
		setCurrentTheme(theme);
		const items = Array.from({ length: 20 }, (_, i) => ({
			value: `opt-${String(i).padStart(2, "0")}`,
			label: `Choice ${String(i).padStart(2, "0")}`,
		}));
		const submitted: string[] = [];
		const model = new SelectFieldModel({
			items,
			maxVisible: 6,
			onSubmit: value => submitted.push(value),
		});
		const term = createTestTerminal(() => ({ layer: <SelectField model={model} label="Pick Option" /> }), {
			columns: 60,
			rows: 14,
			theme,
		});
		terminals.push(term);
		term.render();

		const row0 = term.screen().findIndex(line => line.includes("Choice 00"));
		expect(row0).toBeGreaterThan(-1);
		const barCol = term.screen()[row0]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Scroll to bottom (Choice 14..19 visible).
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen()[row0]).toContain("Choice 14");

		// First click at row0 selects Choice 14 without recentering the list.
		term.mouse({ action: "press", button: "left", row: row0, col: 6, mods: [] });
		term.render();
		expect(term.screen()[row0]).toContain("Choice 14");
		expect(submitted).toEqual([]);

		// Second click at the exact same cell confirms Choice 14.
		term.mouse({ action: "press", button: "left", row: row0, col: 6, mods: [] });
		term.render();
		expect(submitted).toEqual(["opt-14"]);
	});

	test("HistorySearch and PluginSelector keep viewport pin on Left/Right caret motion and ignore stale pin after same-frame query edit + wheel", () => {
		setCurrentTheme(theme);

		// 1. HistorySearch: Left/Right caret movement must not unpin; same-frame query edit + wheel must not revive stale pin.
		const topEntry: HistorySearchEntry = { id: 1000, prompt: "alpha status", created_at: 1_800_000_000 };
		const allEntries: HistorySearchEntry[] = [
			topEntry,
			...Array.from({ length: 24 }, (_, i) => ({
				id: 900 - i,
				prompt: `alpha entry ${String(i + 1).padStart(2, "0")}`,
				created_at: 1_800_000_000 - (i + 1) * 60,
			})),
		];
		const filteredEntries: HistorySearchEntry[] = [
			topEntry,
			...Array.from({ length: 24 }, (_, i) => ({
				id: 500 - i,
				prompt: `alpha filtered ${String(i + 1).padStart(2, "0")}`,
				created_at: 1_799_000_000 - (i + 1) * 60,
			})),
		];
		const historySource: HistorySource = {
			searchSteps: (q, limit) => ({
				next: () => ({ done: true, value: (q.includes("z") ? filteredEntries : allEntries).slice(0, limit) }),
			}),
			getRecent: limit => allEntries.slice(0, limit),
			delete: () => {},
		};
		let histLayer!: UiNode;
		const histTerm = createTestTerminal(
			() => {
				histLayer = (<HistorySearch source={historySource} onSelect={() => {}} onCancel={() => {}} />) as UiNode;
				return { layer: histLayer };
			},
			{ columns: 76, rows: 18, theme },
		);
		terminals.push(histTerm);
		histTerm.focus(histLayer.children()[0]!);
		histTerm.type("al");
		histTerm.render();

		const h0 = histTerm.screen().findIndex(line => line.includes("alpha status"));
		expect(h0).toBeGreaterThan(-1);
		const hBarCol = histTerm.screen()[h0]!.indexOf("█");
		let hBarEnd = h0;
		while (hBarEnd + 1 < histTerm.screen().length && /[█│]/.test(histTerm.screen()[hBarEnd + 1]![hBarCol] ?? ""))
			hBarEnd++;
		histTerm.mouse({ action: "press", button: "left", row: hBarEnd, col: hBarCol, mods: [] });
		histTerm.mouse({ action: "release", button: "left", row: hBarEnd, col: hBarCol, mods: [] });
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("alpha entry 24"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("alpha status"))).toBe(false);

		// Moving search caret with Left and Right must NOT discard the pinned viewport.
		histTerm.press("left");
		histTerm.press("right");
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("alpha entry 24"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("alpha status"))).toBe(false);

		// Same-frame query edit ("z") + wheel-down before render must NOT revive the stale pin.
		histTerm.backend.dispatch({ type: "key", key: { id: "z", kind: "press", raw: "z", text: "z" } });
		histTerm.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: h0 + 1, col: 6, mods: [] },
		});
		histTerm.render();
		expect(histTerm.screen().some(line => line.includes("alpha status"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("❯") && line.includes("alpha filtered 01"))).toBe(true);
		expect(histTerm.screen().some(line => line.includes("alpha filtered 24"))).toBe(false);

		// 2. PluginSelector: Left/Right caret movement preserves the pinned viewport.
		const plugins: PluginItem[] = Array.from({ length: 30 }, (_, i) => ({
			plugin: { name: `tool-${String(i).padStart(2, "0")}`, description: `Plugin tool ${i}` },
			marketplace: "market",
		}));
		let pluginLayer!: UiNode;
		const pluginTerm = createTestTerminal(
			() => {
				pluginLayer = (
					<PluginSelector
						marketplaceCount={1}
						plugins={plugins}
						installedIds={new Set()}
						callbacks={{ onSelect: () => {}, onCancel: () => {} }}
					/>
				) as UiNode;
				return { layer: pluginLayer };
			},
			{ columns: 70, rows: 26, theme },
		);
		terminals.push(pluginTerm);
		const pluginPicker = pluginLayer.children()[0]!;
		pluginTerm.focus(pluginPicker);
		pluginTerm.type("tool");
		pluginTerm.render();

		const p0 = pluginTerm.screen().findIndex(line => line.includes("tool-00"));
		expect(p0).toBeGreaterThan(-1);
		const pBarCol = pluginTerm.screen()[p0]!.indexOf("█");
		let pBarEnd = p0;
		while (pBarEnd + 1 < pluginTerm.screen().length && /[█│]/.test(pluginTerm.screen()[pBarEnd + 1]![pBarCol] ?? ""))
			pBarEnd++;
		pluginTerm.mouse({ action: "press", button: "left", row: pBarEnd, col: pBarCol, mods: [] });
		pluginTerm.mouse({ action: "release", button: "left", row: pBarEnd, col: pBarCol, mods: [] });
		pluginTerm.render();
		expect(pluginTerm.screen().some(line => line.includes("tool-29"))).toBe(true);
		expect(pluginTerm.screen().some(line => line.includes("tool-00"))).toBe(false);

		pluginTerm.press("left");
		pluginTerm.press("right");
		pluginTerm.render();
		expect(pluginTerm.screen().some(line => line.includes("tool-29"))).toBe(true);
		expect(pluginTerm.screen().some(line => line.includes("tool-00"))).toBe(false);
	});
});
