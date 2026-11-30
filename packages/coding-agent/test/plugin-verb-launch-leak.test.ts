import { expect, test } from "bun:test";
import { resolveCliArgv } from "../src/cli-commands";

// Documented plugin verbs must not become prompts, but ordinary prose must (#2935, #4845).
test.each([
	[["list"], "list"],
	[["remove"], "uninstall"],
	[["marketplace"], "marketplace"],
	[["marketplace", "add", "xyz"], "marketplace"],
	[["discover"], "discover"],
	[["upgrade"], "upgrade"],
	[["uninstall"], "uninstall"],
	[["enable"], "enable"],
	[["disable"], "disable"],
	[["uninstall", "code-review@claude-plugins-official"], "uninstall"],
	[["enable", "--scope", "project", "code-review@claude-plugins-official"], "enable"],
] as const)("redirects %j to its documented plugin command", (args, action) => {
	const result = resolveCliArgv([...args]);
	expect(result).not.toHaveProperty("argv");
	expect(result).toMatchObject({ error: expect.stringContaining(`omp plugin ${action}`) });
});

test.each(
	[
		["list", "all", "my files"],
		["remove", "the unused import"],
		["upgrade", "the deps"],
		["marketplace", "research", "for me"],
	].map(args => [args] as const),
)("preserves prose as launch input: %j", args => {
	expect(resolveCliArgv(args)).toEqual({ argv: ["launch", ...args] });
});

test.each([["plugins"], ["plugins", "list"]].map(args => [args] as const))("dispatches the plugins alias: %j", args => {
	expect(resolveCliArgv(args)).toEqual({ argv: args });
});
