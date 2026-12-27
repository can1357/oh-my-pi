import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { finishAppend, openAppendTarget } from "@oh-my-pi/pi-coding-agent/session/session-append";
import { TempDir } from "@oh-my-pi/pi-utils";

it.each([
	["other bytes", "old\nforeign\n"],
	["more than the line", "old\nmine\nforeign\n"],
	["less than before", "ol"],
])("does not finish an append in a file that holds %s", (_name, content) => {
	using temp = TempDir.createSync("omp-append-");
	const file = temp.join("session.jsonl");
	fs.writeFileSync(file, content);
	const target = openAppendTarget(file, "a");
	try {
		expect(() => finishAppend(target, "mine\n", 4)).toThrow("changed");
		expect(fs.readFileSync(file, "utf8")).toBe(content);
	} finally {
		fs.closeSync(target.fd);
	}
});
