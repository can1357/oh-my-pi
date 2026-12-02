import { describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mentionChipAtomizer } from "../../../src/ui/composer/mention-chips";

/** The active theme's glyph for a mention kind (`mention.<kind>`). */
const g = (kind: string) => currentTheme().symbols.symbol(`mention.${kind}`);
const chips = (text: string, atomizer = mentionChipAtomizer()) =>
	atomizer(text, () => false).map(t => [t.expansion, t.label]);

describe("mentionChipAtomizer", () => {
	it("atomizes every mention scheme, keeping trailing punctuation outside the chip", () => {
		const atomizer = mentionChipAtomizer({
			localAgentLabel: id => (id === "Scout" ? "Scout" : undefined),
			peerLabel: (pid, id) => (pid === 4812 ? (id ? `auth-refactor/${id}` : "auth-refactor") : undefined),
			sessionTitle: id => (id === "sess-1234abcd" ? "Refactor mention selector" : undefined),
		});
		const expected = [
			["agent://Scout", `${g("agent")} Scout`],
			["agent://4812/Worker", `${g("peer")} auth-refactor/Worker`],
			["session://sess-1234abcd", `${g("session")} Refactor mention selector`],
			["git://branch/feat/auth", `${g("branch")} feat/auth`],
			["git://commit/a1b2c3d4e5f6", `${g("commit")} a1b2c3d`],
			["git://tag/v1.4.0", `${g("tag")} v1.4.0`],
			["pr://3164", `${g("pr")} #3164`],
			["git://diff", `${g("diff")} uncommitted`],
			["git://diff/staged", `${g("diff")} staged`],
			["git://diff/main", `${g("diff")} vs main`],
			["mcp://test://notes/today", `${g("mcp")} today`],
			["ssh://prod-db/", `${g("ssh")} prod-db`],
			["ssh://prod-db/var/log", `${g("ssh")} prod-db:var/log`],
			["issue://99", `${g("issue")} #99`],
		];
		const text = `Check ${expected.map(([url]) => url).join(", ")}.`;
		const tokens = atomizer(text, () => false);
		expect(tokens.map(t => [t.expansion, t.label])).toEqual(expected);
		expect(text.slice(tokens[0]!.to, tokens[0]!.matchEnd)).toBe(",");
		expect(text.slice(tokens.at(-1)!.to, tokens.at(-1)!.matchEnd)).toBe(".");
	});

	it("disambiguates foreign peers that share a session title by falling back to #<pid>", () => {
		const atomizer = mentionChipAtomizer({ peerLabel: () => "same-title/Worker" });
		expect(chips("Compare agent://1001/Worker and agent://2002/Worker ", atomizer)).toEqual([
			["agent://1001/Worker", `${g("peer")} same-title/Worker`],
			["agent://2002/Worker", `${g("peer")} same-title/Worker #2002`],
		]);
	});

	it("leads a card-form session title with its own icon instead of a second session glyph", () => {
		const atomizer = mentionChipAtomizer({ sessionTitle: () => "🧪 FLAKY: Fix flaky park tests" });
		expect(chips("see session://sess-1 ", atomizer)).toEqual([
			["session://sess-1", "🧪 FLAKY: Fix flaky park tests"],
		]);
	});

	it.each(["!echo pr://3164 ", "$ print('git://branch/main') "])("skips local-execution draft %p", text => {
		expect(chips(text)).toEqual([]);
	});
});
