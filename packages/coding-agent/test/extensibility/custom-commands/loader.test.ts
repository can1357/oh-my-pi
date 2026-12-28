import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { discoverCustomCommands, loadCustomCommands } from "../../../src/extensibility/custom-commands/loader";
import { SYMLINKS_USABLE } from "../../helpers/symlink-support";

const commandSource = (name: string, description: string) =>
	`export default () => ({ name: ${JSON.stringify(name)}, description: ${JSON.stringify(description)}, execute() {} });`;

describe("custom command loader", () => {
	let root: string;
	let commandsDir: string;
	const load = () => loadCustomCommands({ cwd: root, agentDir: root });
	const names = async () => (await load()).commands.map(({ command }) => command.name);

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-custom-command-loader-"));
		commandsDir = path.join(root, "commands");
		await fs.mkdir(commandsDir, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("supports legacy and callable ArkType injection", async () => {
		const commandPath = path.join(commandsDir, "arktype-compat", "index.js");
		await Bun.write(
			commandPath,
			`export default api => {
	const legacy = api.arktype.type("string");
	const current = api.arktype("string");
	if (legacy("ok") !== "ok" || current("ok") !== "ok") throw new Error("ArkType schema failed");
	return { name: "arktype-compat", description: "Checks both ArkType injection forms", execute() {} };
};`,
		);
		const result = await load();
		expect(result.errors.find(error => error.path === commandPath)).toBeUndefined();
		expect(result.commands.map(({ command }) => command.name)).toContain("arktype-compat");
		// The injection must not leak a `type` property onto the shared export.
		expect((type as typeof type & { type?: typeof type }).type).toBeUndefined();
		expect(Object.prototype.propertyIsEnumerable.call(type, "type")).toBeFalse();
	});

	// Sharing one command package between checkouts links it into the commands dir;
	// `readdir(withFileTypes)` reports a link, not a directory, which discovery used to drop.
	it.skipIf(!SYMLINKS_USABLE)("loads a command package linked into the commands dir", async () => {
		const shared = path.join(root, "shared", "linked-cmd");
		const linkedDir = path.join(commandsDir, "linked-cmd");
		await Bun.write(path.join(shared, "index.js"), commandSource("linked-cmd", "Linked shared package"));
		await fs.symlink(shared, linkedDir, "dir");
		const discovered = await discoverCustomCommands({ cwd: root, agentDir: root });
		expect(discovered.paths.map(entry => entry.path)).toContain(path.join(linkedDir, "index.js"));
		const result = await load();
		expect(result.commands.find(({ command }) => command.name === "linked-cmd")?.command.description).toBe(
			"Linked shared package",
		);
	});

	// A link to a file has no index.* inside, so it must stay rejected.
	it.skipIf(!SYMLINKS_USABLE)("rejects a commands dir entry linked to a file", async () => {
		const sharedFile = path.join(root, "shared-command.js");
		await Bun.write(sharedFile, commandSource("file-link", "Link to a file, not a package"));
		await fs.symlink(sharedFile, path.join(commandsDir, "file-link"), "file");
		expect((await discoverCustomCommands({ cwd: root, agentDir: root })).paths).toHaveLength(0);
		expect(await names()).not.toContain("file-link");
	});
});
