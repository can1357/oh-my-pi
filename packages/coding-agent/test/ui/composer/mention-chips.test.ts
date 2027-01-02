import { describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatAtomChip, type MentionChipHost, mentionAtomRanges } from "../../../src/atoms";

/** The active theme's glyph for a mention kind (`mention.<kind>`). */
const g = (kind: string) => currentTheme().symbols.symbol(`mention.${kind}`);
const chips = (text: string, host?: MentionChipHost) =>
	mentionAtomRanges(text, host).map(({ atom }) => {
		const { plainCopy, label } = formatAtomChip(atom);
		return [plainCopy, label];
	});

describe("structured mention tokens", () => {
	it("atomizes every mention scheme, keeping trailing punctuation outside the chip", () => {
		const host: MentionChipHost = {
			localAgentLabel: id => (id === "Scout" ? "Scout" : undefined),
			peerTitle: pid => (pid === 4812 ? "auth-refactor" : undefined),
			sessionTitle: id => (id === "sess-1234abcd" ? "Refactor mention selector" : undefined),
		};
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
			["mcp://test://notes/today", `${g("integration")} today`],
			["help://eval/computer", `${currentTheme().symbols.symbol("cmd.computer")} Computer use`],
			["help://eval/browser", `${currentTheme().symbols.symbol("cmd.globe")} Browser use`],
			["help://eval/media", `${currentTheme().symbols.symbol("icon.camera")} Media generation`],
			["ssh://prod-db/", `${g("ssh")} prod-db`],
			["ssh://prod-db/var/log", `${g("ssh")} prod-db:var/log`],
			["issue://99", `${g("issue")} #99`],
		];
		const text = `Check ${expected.map(([url]) => url).join(", ")}.`;
		const tokens = mentionAtomRanges(text, host);
		expect(chips(text, host)).toEqual(expected);
		expect(text.slice(tokens[0]!.to, tokens[0]!.matchEnd)).toBe(",");
		expect(text.slice(tokens.at(-1)!.to, tokens.at(-1)!.matchEnd)).toBe(".");
	});

	it("retains distinct peer addresses even when their display names coincide", () => {
		const host = { peerTitle: () => "same-title" };
		expect(chips("Compare agent://1001/Worker and agent://2002/Worker ", host)).toEqual([
			["agent://1001/Worker", `${g("peer")} same-title/Worker`],
			["agent://2002/Worker", `${g("peer")} same-title/Worker`],
		]);
	});

	it.each(["!echo pr://3164 ", "$ print('git://branch/main') "])("skips local-execution draft %p", text => {
		expect(chips(text)).toEqual([]);
	});

	it("leaves help docs that switch nothing on as text", () => {
		expect(chips("read help://eval/judge and help://eval/computer/extra")).toEqual([]);
	});
});
