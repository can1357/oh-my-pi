import { afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

let temp: TempDir;
beforeAll(() => Settings.init({ inMemory: true }));
beforeEach(() => {
	temp = TempDir.createSync("write-byte-count-");
});
afterEach(() => temp.remove());

it.each([
	["ASCII over 8 KiB", `${"x".repeat(70)}\n`.repeat(400)],
	["multibyte UTF-8", "héllo 世界 🎉\n".repeat(400)],
	["quotes and backslashes", 'const s = "a\\"b\\\\c";\n'.repeat(500)],
])("reports the UTF-8 bytes written for %s", async (_label, content) => {
	const file = path.join(temp.path(), "out.ts");
	const result = await new WriteTool(fileToolSession(temp.path())).execute("write", { path: file, content });
	const written = (await fs.stat(file)).size;
	expect(written).toBe(Buffer.byteLength(content, "utf8"));
	expect(textOutput(result)).toContain(`Successfully wrote ${written} bytes to out.ts`);
});
