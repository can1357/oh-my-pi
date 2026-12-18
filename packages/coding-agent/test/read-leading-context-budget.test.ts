import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { artifactSession, resultText } from "./helpers/Ucodingagen5";

it.each([
	["hashline", "2"],
	["hashline", "2-3"],
	["line-number", "2"],
])("%s read keeps requested lines past oversized leading context (%s)", async (mode, selector) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "read-leading-context-"));
	try {
		const file = path.join(dir, "minified.js");
		await Bun.write(file, `${"X".repeat(60_000)}\nwanted-line-2\nwanted-line-3\n`);
		const session = artifactSession(dir, {
			"read.summarize.enabled": false,
			...(mode === "line-number" && { "edit.mode": "replace", readLineNumbers: true }),
		});
		const result = await new ReadTool(session).execute("call", { path: `${file}:${selector}` });
		expect(resultText(result)).toContain("wanted-line-2");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
