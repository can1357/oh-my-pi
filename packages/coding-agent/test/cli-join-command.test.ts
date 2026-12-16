import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import Join from "@oh-my-pi/pi-coding-agent/commands/join";
import * as main from "@oh-my-pi/pi-coding-agent/main";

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

	it("accepts --no-local-fallback and trims the link before starting the guest", async () => {
		forceTty();
		let join: Args["join"];
		spyOn(main, "runRootCommand").mockImplementation(async parsed => {
			join = parsed.join;
		});

		await new Join(["--no-local-fallback", " relay.example.sh/abc#key "], config).run();

		expect(join).toEqual({ link: "relay.example.sh/abc#key", noLocalFallback: true });
	});

	it("keeps the local fallback by default and propagates unrelated failures", async () => {
		forceTty();
		const unrelated = new Error("startup crashed");
		let join: Args["join"];
		spyOn(main, "runRootCommand").mockImplementation(async parsed => {
			join = parsed.join;
			throw unrelated;
		});

		await expect(new Join(["relay.example.sh/abc#key"], config).run()).rejects.toBe(unrelated);

		expect(join?.noLocalFallback).toBeFalsy();
	});
});
