/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ProcessWatchNotice } from "../../../../src/session/transcript/messages";
import { ProcessWatch, processWatchRows } from "../../../../src/ui/transcript/messages/async-cards";
import { single } from "./harness";

test("a process-watch notice draws one row per flagged job with its command and output beneath", () => {
	const details: ProcessWatchNotice = {
		jobs: [
			{
				jobId: "bg_7",
				command: "npm install",
				ageMs: 120_000,
				quietMs: 90_000,
				lastOutput: "fetching metadata\nretrying registry",
				verdict: "stalled",
			},
		],
		hostStrain: ["memory pressure"],
	};
	const node = single(<ProcessWatch details={details} visible={signal(true)} />);
	const terminal = paintNode(staticEnvironment(currentTheme()), node, 120).rows.map(stripEscapes).join("\n");
	expect(terminal).toContain("Looks stalled bg_7");
	expect(terminal).toContain("npm install");
	expect(terminal).toContain("retrying registry");
	expect(terminal).toContain("Host shows memory pressure");
	// The job row and the host row are notices; the command and output are the job row's body.
	expect(processWatchRows(details).filter(row => !row.native.body)).toHaveLength(2);
});
