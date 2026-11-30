import { afterAll, expect, it } from "bun:test";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mountTreeSelector } from "../../helpers/tree-selector";
import { messageNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

// A terminal that delivers Shift+Enter as a bare LF (iTerm2 legacy mapping, e.g. Claude Code's
// /terminal-setup) must not have the key reinterpreted as plain Enter inside the /tree selector:
// the composer already treats `\n` as Shift+Enter, and summarize-and-switch must still fire.
it.each([
	["a bare LF", "\n", true],
	["a plain CR", "\r", false],
	["the kitty CSI-u Shift+Enter", "\u001b[13;2u", true],
	["the legacy CSI ~ Shift+Enter", "\u001b[13;2~", true],
])("switches on %s, summarizing only for Shift+Enter", (_, raw, summarize) => {
	const root = messageNode("user", "start");
	const leaf = messageNode("assistant", "response", root);
	const records: { entryId: string; options: { summarize: boolean } }[] = [];
	const term = mountTreeSelector(
		{
			roots: [root],
			currentLeafId: leaf.entry.id,
			onSelect: (entryId, options) => records.push({ entryId, options }),
		},
		{ rows: 40 },
	);
	try {
		// Decoded the way the driver decodes it (legacy terminals: no kitty keyboard protocol);
		// the raw bytes ride along, since a bare LF and a CR both decode to `enter`.
		const key = decodeKey(raw, { kitty: false, backspaceIsCtrl: false })!;
		term.press(key.id, { text: key.raw });
	} finally {
		term.dispose();
	}
	expect(records).toEqual([{ entryId: leaf.entry.id, options: { summarize } }]);
});
