/** The exported page's sidebar nests where the conversation branched, not at bookkeeping journaled beside it. */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../src/session/session-manager";
import { renderExportViewer } from "./helpers/codingagen-18";
import { assistantMessage } from "./helpers/tcodingagen17";

let now = 0;
let clock = 1;
let dir: TempDir | undefined;

afterEach(() => {
	vi.restoreAllMocks();
	dir?.removeSync();
	dir = undefined;
});

/** One prompt and its reply; the run works on for a minute after it, as while it waits for a background job. */
function run(manager: SessionManager, prompt: string): string {
	manager.appendMessage({ role: "user", content: prompt, timestamp: clock++ });
	const reply = manager.appendMessage(assistantMessage(`re ${prompt}`));
	manager.setActive(true);
	now += 60_000;
	manager.setActive(false);
	expect(manager.saveActiveTime()).toBe(true);
	return reply;
}

function session(): SessionManager {
	spyOn(performance, "now").mockImplementation(() => now);
	dir = TempDir.createSync("omp-export-tree-");
	return SessionManager.create(dir.path(), dir.path());
}

/** The sidebar's rows: the branch drawing before each entry, and its text. */
function sidebar(manager: SessionManager) {
	const entries = manager.getEntries().map((entry, at) => ({
		...entry,
		timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(),
	}));
	const { document } = renderExportViewer(entries, manager.getLeafId()!);
	return Array.from(document.querySelectorAll("#tree-container .tree-node")).map(row => ({
		prefix: row.querySelector(".tree-prefix")?.textContent ?? "",
		text: row.querySelector(".tree-content")?.textContent ?? "",
	}));
}

describe("exported session tree", () => {
	it("is flat for a session that never branched, whatever was journaled beside it", () => {
		const manager = session();
		for (const prompt of ["one", "two", "three", "four"]) {
			run(manager, prompt);
			manager.appendSamplingChange({ temperature: 0.5 });
		}
		const rows = sidebar(manager);
		expect(rows.filter(row => /one|two|three|four/.test(row.text))).toHaveLength(8);
		expect(rows.filter(row => row.prefix !== "")).toEqual([]);
	});

	it("nests the branches of a fork that has such an entry beside them", () => {
		const manager = session();
		const fork = run(manager, "one");
		run(manager, "left");
		manager.branch(fork);
		run(manager, "right");
		const prefixOf = (text: string) => sidebar(manager).find(row => row.text.includes(text))?.prefix;
		expect(prefixOf("one")).toBe("");
		expect(prefixOf("right")).toBe("├─ ");
		expect(prefixOf("left")).toBe("└─ ");
	});
});
