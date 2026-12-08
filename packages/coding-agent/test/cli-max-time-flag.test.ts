import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runCli } from "../src/cli";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
});

describe("parseArgs — --max-time flag", () => {
	it.each([
		["3", 3],
		["5s", 5],
		["10m", 600],
		["1h", 3_600],
	])("parses %s as seconds", (value, maxTime) => {
		expect(parseArgs(["--max-time", value, "--print", "hello"])).toMatchObject({
			maxTime,
			print: true,
			messages: ["hello"],
		});
	});

	it.each(["5d", "0", "Infinity"])("rejects invalid time %s", value => {
		expect(() => parseArgs(["--max-time", value])).toThrow("--max-time");
	});

	it("reports invalid --max-time values as CLI usage errors", async () => {
		const previousExitCode = process.exitCode;
		const captured: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			captured.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		});

		try {
			await runCli(["--max-time", "5d", "--print", "hello"]);
			expect(process.exitCode).toBe(2);
		} finally {
			vi.restoreAllMocks();
			process.exitCode = previousExitCode ?? 0;
		}

		const stderr = captured.join("");
		expect(stderr).toContain("Error: Invalid --max-time value");
		expect(stderr).toContain("Run `omp --help` for available flags.");
		expect(stderr).not.toContain("parseMaxTimeSeconds");
		expect(stderr).not.toContain("CliUsageError");
	});
});
