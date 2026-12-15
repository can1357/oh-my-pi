import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import Join from "@oh-my-pi/pi-coding-agent/commands/join";
import * as main from "@oh-my-pi/pi-coding-agent/main";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";

const config = { bin: "omp", version: "0.0.0", commands: new Map() };
const afterRestore: (() => void)[] = [];

function forceTty(): void {
	for (const stream of [process.stdin, process.stdout]) {
		const isTTY = stream.isTTY;
		Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		afterRestore.push(() => Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true }));
	}
}

describe("omp join", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		for (const restore of afterRestore.splice(0)) restore();
	});

	it("exits 1 with the collab error when a --no-local-fallback join fails", async () => {
		forceTty();
		let join: Args["join"];
		spyOn(main, "runRootCommand").mockImplementation(async parsed => {
			join = parsed.join;
			throw new main.CollabJoinError("Failed to join collab session: room closed");
		});
		const quit = spyOn(postmortem, "quit").mockResolvedValue(undefined);
		const stderr = spyOn(process.stderr, "write").mockReturnValue(true);

		await new Join(["--no-local-fallback", " relay.example.sh/abc#key "], config).run();

		expect(join).toEqual({ link: "relay.example.sh/abc#key", noLocalFallback: true });
		expect(stderr).toHaveBeenCalledWith("Failed to join collab session: room closed\n");
		expect(quit).toHaveBeenCalledWith(1);
	});

	it("keeps the local fallback by default and propagates unrelated failures", async () => {
		forceTty();
		const unrelated = new Error("startup crashed");
		let join: Args["join"];
		spyOn(main, "runRootCommand").mockImplementation(async parsed => {
			join = parsed.join;
			throw unrelated;
		});
		const quit = spyOn(postmortem, "quit").mockResolvedValue(undefined);

		await expect(new Join(["relay.example.sh/abc#key"], config).run()).rejects.toBe(unrelated);

		expect(join?.noLocalFallback).toBeFalsy();
		expect(quit).not.toHaveBeenCalled();
	});
});
