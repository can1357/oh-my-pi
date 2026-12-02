import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import { Writable } from "node:stream";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RpcOutputWriter } from "../src/modes/rpc/rpc-output";

afterEach(() => {
	mock.restore();
});

it("rejects overflow before a UTF-8 spool exceeds its byte budget and cleans up once", async () => {
	await using dir = await TempDir.create("@rpc-output-budget-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	const sink = new Writable({ highWaterMark: 1, write() {} });
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 5 });
	try {
		writer.write(["first", "éé\n"]);
		expect(fs.statSync(dir.join("output")).size).toBe(5);
		writer.write(["é", "must not be appended"]);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toContain("spool limit");
		expect(await Bun.file(dir.join("output")).exists()).toBe(false);
		await expect(writer.close()).rejects.toThrow("spool limit");
		writer.write(["after failure"]);
		expect(failures).toHaveLength(1);
	} finally {
		sink.destroy();
	}
});

it("bounds close for a connected non-draining reader and removes its spool", async () => {
	await using dir = await TempDir.create("@rpc-output-close-timeout-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	const sink = new Writable({ highWaterMark: 1, write() {} });
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { closeTimeoutMs: 20 });
	writer.write(["first", "pending"]);
	const closing = writer.close().then(
		() => null,
		(error: Error) => error,
	);
	try {
		const result = await Promise.race([closing, Bun.sleep(500).then(() => "deadline missed")]);
		expect(result).toBeInstanceOf(Error);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toContain("timed out");
		expect(await Bun.file(dir.join("output")).exists()).toBe(false);
		await expect(writer.close()).rejects.toThrow("timed out");
	} finally {
		sink.destroy();
		await closing;
	}
});
