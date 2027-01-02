import { describe, expect, test } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";

describe("resolveCliArgv", () => {
	test.each([
		["inline global flag before acp (#2970)", ["--approval-mode=yolo", "acp"], ["acp", "--approval-mode=yolo"]],
		["space-form global flag before acp", ["--approval-mode", "yolo", "acp"], ["acp", "--approval-mode", "yolo"]],
		[
			"multiple global flags",
			["--approval-mode=yolo", "--model", "gpt", "acp"],
			["acp", "--approval-mode=yolo", "--model", "gpt"],
		],
		["subcommand-shaped option value", ["--model", "acp"], ["launch", "--model", "acp"]],
		["POSIX separator", ["--", "acp"], ["launch", "--", "acp"]],
		[
			"launch prompt",
			["--approval-mode=yolo", "fix", "the bug"],
			["launch", "--approval-mode=yolo", "fix", "the bug"],
		],
		["top-level maintenance command", ["gc", "--apply"], ["gc", "--apply"]],
		[
			"drops space-form launch flags but keeps trailing command flags (#8891)",
			["--cwd", "/tmp", "update", "--force"],
			["update", "--force"],
		],
		["drops inline launch flags", ["--cwd=/tmp", "update"], ["update"]],
		["drops multiple launch flags", ["--model", "gpt", "--cwd", "/x", "update"], ["update"]],
		["keeps leading command flags", ["-c", "update"], ["update", "-c"]],
		[
			"passes overlays to config (#17092)",
			["--config", "o.yml", "--cwd", "/x", "config", "get", "k"],
			["config", "--config", "o.yml", "get", "k"],
		],
		[
			"passes overlays to models (#17092)",
			["--config=o.yml", "models", "--json"],
			["models", "--config=o.yml", "--json"],
		],
		["passes launch flags to acp", ["--cwd", "/x", "acp"], ["acp", "--cwd", "/x"]],
	] as const)("%s", (_name, input, argv) => {
		expect(resolveCliArgv([...input])).toEqual({ argv: [...argv] });
	});

	test("refuses to drop --untrusted-project before a subcommand that cannot honor it", () => {
		expect(resolveCliArgv(["--untrusted-project", "--cwd", "/x", "update"])).toHaveProperty("error");
		expect(resolveCliArgv(["--untrusted-project", "acp"])).toEqual({ argv: ["acp", "--untrusted-project"] });
	});

	test("extension-shadowable `--plan` before another flag does not hide a trailing subcommand", () => {
		expect(resolveCliArgv(["--plan", "--cwd", "/tmp", "update"])).toEqual({ argv: ["update"] });
		const acpResolved = resolveCliArgv(["--plan", "--model", "opus", "acp"]);
		expect(acpResolved).toEqual({ argv: ["acp", "--plan", "--model", "opus"] });
		if ("argv" in acpResolved) {
			expect(parseArgs(acpResolved.argv.slice(1)).model).toBe("opus");
		}
		expect(resolveCliArgv(["--plan", "acp"])).toEqual({ argv: ["launch", "--plan", "acp"] });
	});
});
