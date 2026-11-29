import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type ActCandidate,
	shortlistCandidates,
	unresolvedLookAlikes,
} from "@oh-my-pi/pi-coding-agent/tools/act/candidates";
import { assertActEnabled, isActEnabled } from "@oh-my-pi/pi-coding-agent/tools/act/decide";
import { snapshotCandidates } from "@oh-my-pi/pi-coding-agent/tools/browser/act";
import { axCandidates } from "@oh-my-pi/pi-coding-agent/tools/computer/act";

/** A Wolt-style "Your orders" panel: three "Order again" buttons, two of them told apart only by their card. */
const ORDERS = `- dialog "Your orders" [ref=e1]:
  - heading "Your orders" [level=2] [ref=e2]
  - button "Shopping carts" [ref=e3] [cursor=pointer]
  - button "Order again" [ref=e4] [cursor=pointer]
  - generic [ref=e5]:
    - generic [ref=e6]:
      - text: KFC St Julians
      - text: Delivered · 28/11/2026, 19:25
    - generic [ref=e7]:
      - button "View details" [ref=e8] [cursor=pointer]
      - button "Order again" [ref=e9] [cursor=pointer]
  - generic [ref=e10]:
    - generic [ref=e11]:
      - text: Starbucks St. Julians
      - text: Delivered · 27/11/2026, 15:13
    - generic [ref=e12]:
      - button "View details" [ref=e13] [cursor=pointer]
      - button "Order again" [ref=e14] [cursor=pointer]
- generic [ref=e15] [cursor=pointer]:
  - button "Add to order" [ref=e16]
- generic [ref=e17] [cursor=pointer]:
  - text: Banana Loaf Cake
- 'button "Save: draft" [ref=e18]'`;

function byRef(candidates: readonly ActCandidate[], ref: string): ActCandidate {
	const candidate = candidates.find(entry => entry.ref === ref);
	if (!candidate) throw new Error(`no candidate ${ref}`);
	return candidate;
}

describe("tab.act candidates", () => {
	it("tells same-label buttons apart by the card around them", () => {
		const candidates = snapshotCandidates(ORDERS);
		expect(byRef(candidates, "e9")).toMatchObject({ near: "KFC St Julians · Delivered · 28/11/2026, 19:25" });
		expect(byRef(candidates, "e14")).toMatchObject({
			near: "Starbucks St. Julians · Delivered · 27/11/2026, 15:13",
			in: 'dialog "Your orders"',
		});
		expect(byRef(candidates, "e4").near).toBe("Your orders");
	});

	it("offers the control inside a clickable wrapper, not the wrapper, and reads quoted keys", () => {
		const refs = snapshotCandidates(ORDERS).map(candidate => candidate.ref);
		expect(refs).toContain("e16");
		expect(refs).not.toContain("e15");
		expect(byRef(snapshotCandidates(ORDERS), "e17").label).toBe("Banana Loaf Cake");
		expect(byRef(snapshotCandidates(ORDERS), "e18").label).toBe("Save: draft");
	});

	it("ranks the element whose label and card a long intent names first", () => {
		const candidates = snapshotCandidates(ORDERS);
		expect(shortlistCandidates(candidates, "Order again on the Starbucks St. Julians card", 2)[0]?.ref).toBe("e14");
	});
});

describe("tab.act look-alikes", () => {
	it("keeps look-alikes the intent does not tell apart, and drops them once it names the card", () => {
		const candidates = snapshotCandidates(ORDERS);
		const pick = byRef(candidates, "e14");
		expect(unresolvedLookAlikes(pick, candidates, "Order again").map(candidate => candidate.ref)).toEqual([
			"e4",
			"e9",
		]);
		expect(unresolvedLookAlikes(pick, candidates, "Order again on the Starbucks card")).toEqual([]);
	});

	it("treats links to one destination as the same action", () => {
		const candidates = snapshotCandidates(`- paragraph:
  - link "Italy" [ref=e1]:
    - /url: /wiki/Italy
- table "Infobox":
  - link "Italy" [ref=e2]:
    - /url: /wiki/Italy`);
		expect(unresolvedLookAlikes(byRef(candidates, "e1"), candidates, '"Italy" link')).toEqual([]);
	});

	it("tells look-alike links apart by the destination the intent names", () => {
		const candidates = snapshotCandidates(`- table "Infobox":
  - link "Ancient Rome" [ref=e1]:
    - /url: /wiki/Ancient_Rome
- navigation "Portals":
  - link "Ancient Rome" [ref=e2]:
    - /url: /wiki/Portal:Ancient_Rome`);
		const intent = "pick the link to go to Ancient Rome";
		expect(unresolvedLookAlikes(byRef(candidates, "e1"), candidates, intent)).toEqual([]);
		expect(unresolvedLookAlikes(byRef(candidates, "e2"), candidates, intent).map(c => c.ref)).toEqual(["e1"]);
	});
});

/** A macOS System Settings window as `ax()` prints it: app, values, states, actions, and a long quoted label. */
const SETTINGS = `- window "Wi-Fi" [ref=e1] app=System Settings (focused)
  - group [ref=e2]:
    - outline "Sidebar" [ref=e3]
      - row [ref=e4]
        - cell [ref=e5]
          - statictext "Wi-Fi" [ref=e6]
      - row [ref=e7] (selected)
        - cell [ref=e8]
          - statictext "Network" [ref=e9]
      - row [ref=e17]
        - cell [ref=e18]
          - button "Appearance" [ref=e19]
    - scrollbar [ref=e20]: "0"
    - group "Known Networks" [ref=e10]
      - statictext "Office \\"5G\\"" [ref=e11]
      - button "Details…" [ref=e12]
      - statictext "Home" [ref=e13]
      - button "Details…" [ref=e14] (disabled)
    - textfield "Search" [ref=e15]: "wifi" (focused)
    - popupbutton "Ask to join networks" [ref=e16]: "Notify" actions=showMenu`;

describe("win.act candidates", () => {
	it("reads AX lines into controls named by the text around them", () => {
		const candidates = axCandidates(SETTINGS);
		expect(byRef(candidates, "e5")).toMatchObject({ role: "cell", label: "Wi-Fi", in: 'outline "Sidebar"' });
		expect(byRef(candidates, "e12")).toMatchObject({
			label: "Details…",
			near: 'Office "5G"',
			in: 'group "Known Networks"',
		});
		expect(byRef(candidates, "e14")).toMatchObject({ near: "Home", states: ["disabled"] });
		expect(byRef(candidates, "e15")).toMatchObject({ label: "Search", value: "wifi", states: ["focused"] });
		expect(byRef(candidates, "e16")).toMatchObject({ value: "Notify", states: ["actions=showMenu"] });
		const refs = candidates.map(candidate => candidate.ref);
		expect(refs).not.toContain("e6");
		// The unnamed cell only wraps its button; the text beside the sidebar (a scrollbar's position, the pane next
		// to it) is not the button's own surroundings.
		expect(refs).not.toContain("e18");
		expect(byRef(candidates, "e19")).toMatchObject({ label: "Appearance", in: 'outline "Sidebar"' });
		expect(byRef(candidates, "e19").near).toBeUndefined();
	});
});

describe("act gating", () => {
	const session = (mode: "auto" | "on" | "off") =>
		({ cwd: process.cwd(), settings: Settings.isolated({ "act.enabled": mode }) }) as unknown as ToolSession;

	it("follows act.enabled, with auto off while no native judge is resolvable", () => {
		expect(isActEnabled(session("on"))).toBe(true);
		expect(isActEnabled(session("off"))).toBe(false);
		expect(isActEnabled(session("auto"))).toBe(false);
	});

	it("refuses a call while off, naming why", () => {
		expect(() => assertActEnabled(session("off"), "tab.act")).toThrow(
			"tab.act() is disabled for this session: act.enabled is off",
		);
		expect(() => assertActEnabled(session("auto"), "win.expect")).toThrow(
			"win.expect() is disabled for this session: the judge role has no native judge (act.enabled: auto)",
		);
	});
});
