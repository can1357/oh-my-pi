import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { runCli } from "@oh-my-pi/pi-mnemopi/cli";
import { capture, isolatedDataDir } from "./helpers/Umnemopi1";

const root = isolatedDataDir();

async function cli(args: readonly string[], dataDir = root()) {
	const io = capture({ dataDir });
	const code = await runCli(args, io.context);
	return { code, stdout: io.stdout, stderr: io.stderr };
}

describe("CLI user-facing errors and export counts", () => {
	it.each([
		[["remember"], 2, "Usage: mnemopi store <content> [source] [importance]"],
		[["recall"], 2, "Usage: mnemopi recall <query> [top_k]"],
		[["update", "missing-id"], 2, "Usage: mnemopi update <memory_id> <new_content> [importance]"],
		[["delete"], 2, "Usage: mnemopi delete <memory_id>"],
		[["import"], 2, "Usage: mnemopi import <file.json>"],
		[["export"], 2, "Usage: mnemopi export <file.json>"],
		[["bank"], 2, "Usage: mnemopi bank <list|create|delete> [name]"],
		[["store", "hello", "cli", "NaN"], 2, "importance must be a number"],
		[["recall", "hello", "NaN"], 2, "top_k must be an integer"],
		[["update", "missing-id", "content", "NaN"], 2, "importance must be a number"],
		[["update", "missing-id", "content"], 1, "Memory not found: missing-id"],
		[["delete", "missing-id"], 1, "Memory not found: missing-id"],
		[["bank", "create", "bad/name"], 2, "Invalid bank name"],
		[["bank", "create"], 2, "Usage: mnemopi bank create <name>"],
		[["bank", "delete"], 2, "Usage: mnemopi bank delete <name>"],
		[["bank", "nope"], 2, "Unknown bank command: nope"],
		[["bank", "delete", "missing_bank"], 1, "Bank not found: missing_bank"],
		[["no-such-command"], 2, "Unknown command: no-such-command"],
	] as const)("fails %j without a traceback", async (args, code, message) => {
		const result = await cli(args);
		expect(result).toMatchObject({ code, stdout: "" });
		expect(result.stderr).toContain(message);
		expect(result.stderr).not.toContain("Traceback");
	});

	it.each([
		[undefined, "Import file not found"],
		["[]", "Import file must contain a Mnemopi export object"],
		["{not valid json", "Invalid JSON"],
	] as const)("rejects invalid import payload %s", async (payload, message) => {
		const filename = path.join(root(), "input.json");
		if (payload !== undefined) await Bun.write(filename, payload);
		const result = await cli(["import", filename]);
		expect(result).toMatchObject({ code: 1, stdout: "" });
		expect(result.stderr).toContain(message);
		expect(result.stderr).not.toContain("Traceback");
	});

	it("reports actual memory counts on export and import", async () => {
		const source = path.join(root(), "source");
		const filename = path.join(root(), "export.json");
		expect((await cli(["store", "exported memory"], source)).code).toBe(0);
		expect(await cli(["export", filename], source)).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("Exported 1 working, 0 episodic"),
		});
		expect(await cli(["import", filename], path.join(root(), "imported"))).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("Imported 1 working, 0 episodic"),
		});
	});
});
