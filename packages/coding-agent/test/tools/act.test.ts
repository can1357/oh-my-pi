import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgmentBridge from "@oh-my-pi/pi-coding-agent/eval/judgment-bridge";
import type { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type ActCandidate,
	intentParent,
	shortlistCandidates,
	unresolvedLookAlikes,
} from "@oh-my-pi/pi-coding-agent/tools/act/candidates";
import {
	assertActEnabled,
	isActEnabled,
	type PickScreen,
	pickTarget,
} from "@oh-my-pi/pi-coding-agent/tools/act/decide";
import { snapshotCandidates } from "@oh-my-pi/pi-coding-agent/tools/browser/act";
import { axCandidates } from "@oh-my-pi/pi-coding-agent/tools/computer/act";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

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

/** A Wikipedia lead photo, a second photo, two links and an unnamed button. */
const PHOTOS = `- figure "A cup of espresso served in Ventimiglia, Italy" [ref=e1]:
  - link [ref=e2] [cursor=pointer]:
    - /url: https://en.wikipedia.org/wiki/File:Tazzina.jpg
    - img [ref=e3]
  - text: A cup of espresso served in Ventimiglia, Italy
- link "Italy" [ref=e4] [cursor=pointer]:
  - /url: /wiki/Italy
- link "Coffee" [ref=e5] [cursor=pointer]:
  - /url: /wiki/Coffee
- button [ref=e6] [cursor=pointer]
- figure "An advertisement for a caffè espresso machine" [ref=e7]:
  - link [ref=e8] [cursor=pointer]:
    - /url: https://en.wikipedia.org/wiki/File:Victoria_Arduino.jpg
    - img [ref=e9]`;

/** A bank's open navigation menu: `javascript:void(0)` links, one "Kredi Kartı" under each of two menus. */
const MENUS = `- navigation [ref=e1]:
  - list [ref=e2]:
    - listitem [ref=e3]:
      - link "Hesap ve Ürün" [ref=e4] [cursor=pointer]:
        - /url: javascript:void(0)
      - list [ref=e5]:
        - listitem [ref=e6]:
          - link "Hesap" [ref=e7] [cursor=pointer]:
            - /url: javascript:void(0)
        - listitem [ref=e8]:
          - link "Kredi Kartı" [ref=e9] [cursor=pointer]:
            - /url: javascript:void(0)
    - listitem [ref=e10]:
      - link "Kart" [ref=e11] [cursor=pointer]:
        - /url: javascript:void(0)
      - list [ref=e12]:
        - listitem [ref=e13]:
          - link "Kredi Kartı" [ref=e14] [cursor=pointer]:
            - /url: javascript:void(0)`;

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

	it("keeps a button named only by a symbol the intent quotes", () => {
		const filters = Array.from({ length: 4 }, (_, i) => `- button "Filter ${i}" [ref=e${i}]`).join("\n");
		const candidates = snapshotCandidates(`${filters}
- button "−" [ref=e10]
- button "+" [ref=e11]`);
		expect(shortlistCandidates(candidates, 'press the "+" button', 2)[0]?.ref).toBe("e11");
	});

	it("cuts a symbol label that is only part of the one the intent quotes, with or without its spaces", () => {
		const candidates = snapshotCandidates(`- button "+" [ref=e1]
- button "++" [ref=e2]
- button "+ / −" [ref=e3]`);
		const first = (intent: string) => shortlistCandidates(candidates, intent, 1).map(candidate => candidate.ref);
		expect(first('press the "++" button')).toEqual(["e2"]);
		expect(first('press the "+ / −" button')).toEqual(["e3"]);
		expect(first('press the "+/−" button')).toEqual(["e3"]);
	});

	it("keeps the named control when more buttons than fit share a symbol the intent uses as punctuation", () => {
		const rows = Array.from({ length: 4 }, (_, i) => `- button "-" [ref=e${i}]`).join("\n");
		const candidates = snapshotCandidates(`${rows}
- button "Proceed to checkout" [ref=e10]`);
		expect(shortlistCandidates(candidates, "the checkout button - bottom right", 2)[0]?.ref).toBe("e10");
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

	it("tells buttons named only by symbols apart by the symbol", () => {
		const candidates = snapshotCandidates(`- group "Milk" [ref=e1]:
  - button "−" [ref=e2]
  - button "+" [ref=e3]
- group "Bread" [ref=e4]:
  - button "+" [ref=e5]`);
		const pick = byRef(candidates, "e3");
		expect(unresolvedLookAlikes(pick, candidates, "the + button").map(candidate => candidate.ref)).toEqual(["e5"]);
		expect(unresolvedLookAlikes(pick, candidates, "the + button for Milk")).toEqual([]);
	});

	it("keeps buttons named only by icon font glyphs as look-alikes", () => {
		const candidates = snapshotCandidates(`- button "\uE001" [ref=e1]
- button "\uE002" [ref=e2]`);
		expect(
			unresolvedLookAlikes(byRef(candidates, "e1"), candidates, "settings").map(candidate => candidate.ref),
		).toEqual(["e2"]);
	});

	it("tells a section's edit link apart by the heading the intent names in full", () => {
		const candidates = snapshotCandidates(`- region "History" [ref=e1]:
  - generic [ref=e2]:
    - heading "History" [level=2] [ref=e3]
    - link "edit" [ref=e4] [cursor=pointer]:
      - /url: /w/index.php?title=Espresso&action=edit&section=2
  - region "Early history" [ref=e5]:
    - generic [ref=e6]:
      - heading "Early history" [level=3] [ref=e7]
      - link "edit" [ref=e8] [cursor=pointer]:
        - /url: /w/index.php?title=Espresso&action=edit&section=3`);
		expect(unresolvedLookAlikes(byRef(candidates, "e4"), candidates, "edit the History section")).toEqual([]);
		expect(unresolvedLookAlikes(byRef(candidates, "e8"), candidates, "edit the Early history section")).toEqual([]);
		expect(unresolvedLookAlikes(byRef(candidates, "e4"), candidates, "edit a section").map(c => c.ref)).toEqual([
			"e8",
		]);
	});

	it("offers an unnamed image link as a picture that picture words find and tell apart", () => {
		const candidates = snapshotCandidates(PHOTOS);
		const photo = byRef(candidates, "e2");
		expect(photo).toMatchObject({ image: true, in: 'figure "A cup of espresso served in Ventimiglia, Italy"' });
		expect(shortlistCandidates(candidates, "the photo at the top", 1).map(c => c.ref)).toEqual(["e2"]);
		// The unnamed button reads as alike as the photo does, but shows no picture; the other photo stays alike.
		expect(unresolvedLookAlikes(photo, candidates, "the photo at the top").map(c => c.ref)).toEqual(["e8"]);
		expect(unresolvedLookAlikes(photo, candidates, "the unnamed control").map(c => c.ref)).toEqual(["e6", "e8"]);
	});

	it("reads a text link without its decorative picture, so it looks like its twin", () => {
		const candidates = snapshotCandidates(`- navigation "Main" [ref=e1]:
  - link "Creators navArrow" [ref=e2] [cursor=pointer]:
    - text: Creators
    - img "navArrow" [ref=e3]
- contentinfo [ref=e4]:
  - link "Creators" [ref=e5] [cursor=pointer]
- button "Close dialog" [ref=e6]:
  - img "Close" [ref=e7]`);
		const nav = byRef(candidates, "e2");
		expect(nav.label).toBe("Creators");
		expect(nav.image).toBeUndefined();
		// An aria-label is the element's own name, not its content.
		expect(byRef(candidates, "e6").label).toBe("Close dialog");
		expect(unresolvedLookAlikes(nav, candidates, '"Creators"').map(c => c.ref)).toEqual(["e5"]);
		expect(unresolvedLookAlikes(nav, candidates, "Creators in the Main navigation")).toEqual([]);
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

describe("tab.act menus", () => {
	it("reads the menu item each submenu link sits under", () => {
		const candidates = snapshotCandidates(MENUS);
		expect(byRef(candidates, "e7").menu).toBe("Hesap ve Ürün");
		expect(byRef(candidates, "e14").menu).toBe("Kart");
		expect(byRef(candidates, "e4").menu).toBeUndefined();
	});

	it("reads the parent an intent names", () => {
		expect(intentParent("click 'Hesap' under the Hesap ve Ürün menu")).toBe("Hesap ve Ürün");
		expect(intentParent("Kart › Kredi Kartı")).toBe("Kart");
		expect(intentParent("Kart > Kredi Kartı")).toBe("Kart");
		expect(intentParent("Sign in under the 'Account' dropdown")).toBe("Account");
		expect(intentParent("Sign in")).toBeUndefined();
		expect(intentParent("click Settings in the header")).toBeUndefined();
	});

	const session = { settings: Settings.isolated() } as unknown as ToolSession;
	const pickIn = async (intent: string, probabilities: Record<string, number>) => {
		const asked: string[][] = [];
		spyOn(judgmentBridge, "sessionJudge").mockReturnValue({
			judge: async ({ questions }: { questions: { target: { criteria: Record<string, unknown> } } }) => {
				asked.push(Object.keys(questions.target.criteria));
				return { answers: { target: { type: "choice", probabilities } } };
			},
		} as unknown as ChainJudge);
		const candidates = snapshotCandidates(MENUS);
		const decision = await pickTarget(session, { intent, page: {}, candidates, handle: "tab", verb: "click" });
		return { decision, asked: asked[0] ?? [] };
	};

	it("chooses among the named menu's items, so the parent item cannot win", async () => {
		const { decision, asked } = await pickIn("click 'Hesap' under the Hesap ve Ürün menu", { e7: 0.9, none: 0.1 });
		expect(decision.ref).toBe("e7");
		expect(asked).toContain("e7");
		expect(asked).not.toContain("e4");
	});

	it("tells same-named items apart by the menu path the intent gives", async () => {
		const { decision } = await pickIn("Kart › Kredi Kartı", { e14: 0.9, none: 0.1 });
		expect(decision).toMatchObject({ ref: "e14", menu: "Kart" });
	});
});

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

	it("decodes the escapes ax() writes, so a multi-line field reads as separate words", () => {
		const notes = String.raw`- window "notes.txt" [ref=e1] app=TextEdit
  - scrollarea [ref=e2]
    - textarea [ref=e3]: "first line\nsecond\tcolumn \"quoted\" C:\\dir\u0007" (focused)`;
		expect(byRef(axCandidates(notes), "e3")).toMatchObject({
			label: 'first line second column "quoted" C:\\dir\u0007',
			states: ["focused"],
		});
	});
});

describe("tab.act screenshot check", () => {
	afterEach(() => mock.restore());
	const session = { cwd: process.cwd(), settings: Settings.isolated() } as unknown as ToolSession;
	// KFC's "Order again" (e9) and the lead photo (e2) sit at the top left of the screenshot; the rest are off it.
	const shot: PickScreen = {
		image: { type: "image", data: "", mimeType: "image/png" },
		rectOf: ({ ref }) =>
			ref === "e9" || ref === "e2" ? { left: 0.1, top: 0.4, right: 0.3, bottom: 0.5 } : undefined,
	};
	const pick = (
		intent: string,
		probabilities: Record<string, number>,
		box: { left: number; top: number; right: number; bottom: number },
		snapshot = ORDERS,
	) => {
		spyOn(judgmentBridge, "sessionJudge").mockReturnValue({
			judge: async () => ({
				answers: { target: { type: "choice", probabilities }, where: { type: "box", box, confidence: 0.7 } },
			}),
		} as unknown as ChainJudge);
		const screen = mock(async () => shot);
		const candidates = snapshotCandidates(snapshot);
		const decision = pickTarget(session, { intent, page: {}, candidates, handle: "tab", verb: "click", screen });
		return { decision, screen };
	};
	const onE9 = { left: 0.15, top: 0.42, right: 0.25, bottom: 0.48 };
	const unsure = { e9: 0.7, e14: 0.2, none: 0.1 };

	it("acts on an unsure pick once the second look's box lands inside it, and refuses otherwise", async () => {
		expect(await pick("Order again from KFC", unsure, onE9).decision).toMatchObject({ ref: "e9", confirmed: true });
		await expect(pick("Order again from KFC", unsure, { ...onE9, left: 0.6, right: 0.7 }).decision).rejects.toThrow(
			"below 0.85, and the screenshot does not confirm it",
		);
	});

	it("refuses look-alikes the intent does not tell apart, confirmed or not", async () => {
		await expect(pick("Order again", unsure, onE9).decision).rejects.toThrow(
			"the intent names nothing that tells them apart",
		);
	});

	it("tells look-alike pictures apart once the second look confirms one", async () => {
		const photos = { e2: 0.9, e8: 0.05, none: 0.05 };
		expect(await pick("the photo in the infobox", photos, onE9, PHOTOS).decision).toMatchObject({
			ref: "e2",
			confirmed: true,
		});
		await expect(
			pick("the photo in the infobox", photos, { ...onE9, left: 0.6, right: 0.7 }, PHOTOS).decision,
		).rejects.toThrow("the intent names nothing that tells them apart");
	});

	it("takes no screenshot for a pick the text is sure of", async () => {
		const { decision, screen } = pick("Shopping carts", { e3: 0.95, none: 0.05 }, onE9);
		expect(await decision).toMatchObject({ ref: "e3" });
		expect((await decision).confirmed).toBeUndefined();
		expect(screen).not.toHaveBeenCalled();
	});

	it("reads a snapshot's boxes as candidate rectangles", () => {
		const [candidate] = snapshotCandidates('- button "Go" [ref=e1] [cursor=pointer] [box=573,-75,29,18]');
		expect(candidate).toMatchObject({ box: { x: 573, y: -75, width: 29, height: 18 } });
		expect(candidate!.states).toBeUndefined();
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

	it.each([false, true])("tracks judge, catalog, credential and active provider changes (full catalog: %s)", full => {
		const provider = "act-gate-test";
		const selector = `${provider}/decision`;
		const local = getBundledModel("local", "qwen2.5-1.5b")!;
		const settings = Settings.isolated({
			modelRoles: { judge: selector },
			"retry.fallbackChains": { judge: [] },
			"act.enabled": "auto",
			"models.noJudge": true,
		});
		const auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, "/nonexistent/act-gate-models.yml", { settings });
		const source = `ext://${provider}`;
		const register = (api: "typesafe" | "openai-completions") =>
			registry.registerProvider(
				provider,
				{
					api,
					apiKey: "test-key",
					baseUrl: "https://example.invalid",
					models: [
						{
							id: "decision",
							name: "Decision",
							kind: api === "typesafe" ? "judge" : "chat",
							reasoning: false,
							input: ["text"],
							cost: local.cost,
							contextWindow: 8192,
							maxTokens: 1024,
						},
					],
				},
				source,
			);
		try {
			register("typesafe");
			if (full) registry.getAll("all");
			const native = registry.find(provider, "decision")!;
			let active = native;
			const toolSession: ToolSession = {
				settings,
				modelRegistry: registry,
				cwd: process.cwd(),
				hasUI: false,
				getActiveModel: () => active,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			};
			expect(isActEnabled(toolSession)).toBe(true);
			active = local;
			expect(isActEnabled(toolSession)).toBe(false);
			active = native;
			auth.keys.removeConfig(provider);
			expect(isActEnabled(toolSession)).toBe(false);
			auth.keys.setRuntime(provider, "test-key");
			expect(isActEnabled(toolSession)).toBe(true);
			cfgModelRoles.override(settings, { judge: `${local.provider}/${local.id}` });
			expect(isActEnabled(toolSession)).toBe(false);
			cfgModelRoles.override(settings, { judge: selector });
			expect(isActEnabled(toolSession)).toBe(true);
			register("openai-completions");
			expect(isActEnabled(toolSession)).toBe(false);
		} finally {
			registry.clearSourceRegistrations(source);
			auth.close();
		}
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
