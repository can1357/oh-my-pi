import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

describe("RPC local:// files", () => {
	let client: RpcClient;
	let temp: TempDir;

	beforeEach(async () => {
		temp = TempDir.createSync("omp-rpc-local-");
		const directory = temp.path();
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "fork-rpc-agent.ts"), directory],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		await client.start();
	});

	afterEach(async () => {
		await client.stop();
		await temp.remove();
	});

	/** The `local://` folder of the session the process is on now. */
	async function localRoot(): Promise<string> {
		const { sessionFile } = await client.getState();
		return path.join(sessionFile!.replace(/\.jsonl$/, ""), "local");
	}

	/** Write `name` with its own text as content, last changed at `seconds`. */
	async function put(root: string, name: string, seconds: number): Promise<void> {
		const file = path.join(root, name);
		await Bun.write(file, name);
		await fs.utimes(file, seconds, seconds);
	}

	test("lists files newest first, and every listed url opens its own file", async () => {
		expect(await client.getLocalFiles()).toEqual([]);

		const root = await localRoot();
		// Names a plain `local://${name}` address would misread.
		const names = ["14.log", "plans/a b.md", "100%25.md", "a#b?c.md", " padded.md "];
		for (const [index, name] of names.entries()) await put(root, name, 1000 - index);

		const files = await client.getLocalFiles();
		expect(files.map(file => file.name)).toEqual(names);
		expect(files[0]).toEqual({ name: "14.log", url: "local://14.log", size: 6, mtimeMs: 1_000_000 });
		for (const file of files) {
			expect(await Bun.file(await client.resolveLocalFile(file.url)).text()).toBe(file.name);
		}
		// What a user types after `/local`.
		expect(await Bun.file(await client.resolveLocalFile("plans/a b.md")).text()).toBe("plans/a b.md");
	}, 30_000);

	test("refuses what is not a file of the session", async () => {
		const root = await localRoot();
		await put(root, "plans/a.md", 1000);
		await Bun.write(temp.join("outside.md"), "outside");
		await fs.symlink(temp.join("outside.md"), path.join(root, "link.md"));

		expect((await client.getLocalFiles()).map(file => file.name)).toEqual(["plans/a.md"]);
		for (const [target, message] of [
			["missing.md", /Local file not found: local:\/\/missing\.md/],
			["plans", /is a directory/],
			["  ", /Enter a local:\/\/ file name/],
			["link.md", /escapes/],
			["../../outside.md", /./],
			["skill://caveman", /./],
			[7 as unknown as string, /`target` must be a string/],
		] as const) {
			expect(await rejectionOf(client.resolveLocalFile(target))).toMatchObject({
				message: expect.stringMatching(message),
			});
		}
	}, 30_000);

	test("checks a listed file again when it is opened", async () => {
		const root = await localRoot();
		await put(root, "notes.md", 1000);
		const [listed] = await client.getLocalFiles();

		await Bun.write(temp.join("outside.md"), "outside");
		await fs.rm(path.join(root, "notes.md"));
		await fs.symlink(temp.join("outside.md"), path.join(root, "notes.md"));
		expect(await rejectionOf(client.resolveLocalFile(listed!.url))).toMatchObject({
			message: expect.stringMatching(/escapes/),
		});
	}, 30_000);

	test("follows the session the process is on", async () => {
		await put(await localRoot(), "notes.md", 1000);
		expect(await client.getLocalFiles()).toHaveLength(1);

		await client.newSession();
		expect(await client.getLocalFiles()).toEqual([]);
		expect(await rejectionOf(client.resolveLocalFile("local://notes.md"))).toMatchObject({
			message: expect.stringMatching(/not found/),
		});
	}, 30_000);
});
