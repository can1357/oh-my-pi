import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { updateAgyBinary } from "../src/providers/antigravity-cli/binary";
import type { FetchImpl } from "../src/types";

const executable = process.platform === "win32" ? "agy.exe" : "agy";
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("keeps only the new and the previous release after an update", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-"));
	dirs.push(directory);
	for (const version of ["1.0.0", "1.1.0"]) {
		fs.mkdirSync(path.join(directory, version));
		fs.writeFileSync(path.join(directory, version, executable), "old");
	}
	fs.writeFileSync(path.join(directory, "install.json"), JSON.stringify({ version: "1.1.0", checkedAt: 0 }));
	const payload = new TextEncoder().encode("new release");
	const fetchImpl = (async (input: string | URL | Request) =>
		String(input).endsWith(".json")
			? Response.json({
					version: "1.2.0",
					url: "https://storage.googleapis.com/antigravity-public/agy",
					sha512: new Bun.CryptoHasher("sha512").update(payload).digest("hex"),
				})
			: new Response(payload)) as FetchImpl;

	const binary = await updateAgyBinary(directory, fetchImpl);

	expect(binary).toBe(path.join(directory, "1.2.0", executable));
	expect(fs.existsSync(path.join(directory, "1.1.0", executable))).toBe(true);
	expect(fs.existsSync(path.join(directory, "1.0.0"))).toBe(false);
});
