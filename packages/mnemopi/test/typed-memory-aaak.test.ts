import { expect, it } from "bun:test";
import { encode } from "@oh-my-pi/pi-mnemopi/core/aaak";

it.each([
	[
		"PREFERENCE: Imperial units for GPS, 12-hour time format ( 5:30 PM )",
		"PREF|Imperial units→GPS | 12-hour time format (5:30 PM)",
	],
	[
		"User asked for real-time transcription and translation using self-hosted automation",
		"ASK RT transc+transl→selfhost auto",
	],
	["User email is alice@example.com, GitHub: alice", "@alice@example.com | GH:alice"],
	["PREF|dark-mode", "PREF|dark-mode"],
	["TASK: backup working correctly, migration completed", "TASK: backup OK | migration DONE"],
	["The migration is incomplete; the tests completed.", "The migration is incomplete; the tests DONE."],
	["Nightly automations cover transcriptions", "Nightly automations cover transcriptions"],
])("encodes AAAK text: %s", (original, compacted) => {
	expect(encode(original)).toBe(compacted);
});
