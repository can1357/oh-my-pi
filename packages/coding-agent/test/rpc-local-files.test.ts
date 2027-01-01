import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const FIXTURE = path.join(import.meta.dir, "fixtures", "fork-rpc-agent.ts");

describe("RPC local:// files", () => {
	let client: RpcClient;
	let temp: TempDir;

	beforeEach(async () => {
		temp = TempDir.createSync("omp-rpc-local-");
		const directory = temp.path();
		client = new RpcClient({
			command: [process.execPath, FIXTURE, directory],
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
		const names = ["14.log", "plans/a b.md", "100%25.md", "a#b.md", "..notes.md", "plans/..draft.md"];
		// Windows filenames cannot contain `?` or end with a space.
		if (process.platform !== "win32") names.push("a?b.md", " padded.md ");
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
		] as const) {
			expect(await rejectionOf(client.resolveLocalFile(target))).toMatchObject({
				message: expect.stringMatching(message),
			});
		}
	}, 30_000);

	test("refuses a target that is not a string", async () => {
		const child = Bun.spawn([process.execPath, FIXTURE, temp.path()], {
			cwd: temp.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: temp.path(), PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		try {
			child.stdin.write(`${JSON.stringify({ id: "bad", type: "resolve_local_file", target: 7 })}\n`);
			child.stdin.flush();
			const answer = async () => {
				for await (const frame of readJsonl<unknown>(child.stdout)) {
					if (isRecord(frame) && frame.id === "bad") return frame;
				}
				return undefined;
			};
			expect(await withTimeout(answer(), 15_000, "No answer to resolve_local_file")).toMatchObject({
				type: "response",
				command: "resolve_local_file",
				success: false,
				error: expect.stringMatching(/`target` must be a string/),
			});
		} finally {
			child.kill("SIGKILL");
			await child.exited;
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
