import { expect, it } from "bun:test";
import { extractLeadingCdTarget, lexShellCommand, readShellWord } from "@oh-my-pi/pi-coding-agent/tools/shell-tokenize";

describe("lexShellCommand", () => {
	it("splits words from separators, keeping verbatim spelling beside the quote-removed value", () => {
		const command = `git -C "my repo" log && echo 'a b' 2>&1`;
		const tokens = lexShellCommand(command);
		// Rewriters reassemble commands from `raw`, so the pieces must reproduce the input exactly.
		expect(tokens.map(token => token.raw).join("")).toBe(command);
		expect(tokens.filter(token => token.kind === "word").map(token => token.value)).toEqual([
			"git",
			"-C",
			"my repo",
			"log",
			"echo",
			"a b",
			"2>",
			"1",
		]);
	});

	it("drops a backslash-newline from the word value only when asked, and keeps the raw spelling", () => {
		const command = "nice \\\nomp";
		expect(
			lexShellCommand(command)
				.filter(token => token.kind === "word")
				.map(token => token.value),
		).toEqual(["nice", "\nomp"]);
		const joined = lexShellCommand(command, { joinContinuations: true });
		expect(joined.map(token => token.raw).join("")).toBe(command);
		expect(joined.filter(token => token.kind === "word").map(token => token.value)).toEqual(["nice", "omp"]);
		expect(
			lexShellCommand('echo "a\\\nb"', { joinContinuations: true })
				.filter(token => token.kind === "word")
				.map(token => token.value),
		).toEqual(["echo", "ab"]);
		expect(
			lexShellCommand("echo 'a\\\nb'", { joinContinuations: true })
				.filter(token => token.kind === "word")
				.map(token => token.value),
		).toEqual(["echo", "a\\\nb"]);
	});
it("preserves shell token spelling for reassembly and yields unquoted word values", () => {
	const command = `git -C "my repo" log && echo 'a b' 2>&1`;
	const tokens = lexShellCommand(command);
	expect(tokens.map(token => token.raw).join("")).toBe(command);
	expect(tokens.filter(token => token.kind === "word").map(token => token.value)).toEqual([
		"git",
		"-C",
		"my repo",
		"log",
		"echo",
		"a b",
		"2>",
		"1",
	]);
});

it.each([
	["/some/dir &&", "/some/dir", "&&"],
	["/tmp;", "/tmp", ";"],
	["/tmp&&", "/tmp", "&&"],
	['"/my dir" &&', "/my dir", "&&"],
	["'/a b' &&", "/a b", "&&"],
	[String.raw`/a\ b &&`, "/a b", "&&"],
	["~/proj &&", "~/proj", "&&"],
	["'/tmp/*?[abc]{x,y}' &&", "/tmp/*?[abc]{x,y}", "&&"],
	['"/tmp/*?[abc]{x,y}" &&', "/tmp/*?[abc]{x,y}", "&&"],
	[String.raw`/tmp/\*\?\[abc\]\{x,y\} &&`, "/tmp/*?[abc]{x,y}", "&&"],
	["'$HOME' &&", "$HOME", "&&"],
	[String.raw`\$HOME &&`, "$HOME", "&&"],
	[String.raw`"\$HOME" &&`, "$HOME", "&&"],
] as const)("extracts literal leading cd target from %s", (prefix, path, separator) => {
	expect(extractLeadingCdTarget(`cd ${prefix}echo ok`)).toEqual({ path, rest: "echo ok", separator });
});

it.each([
	"cd /tmp\\\n&& echo",
	'cd "/tmp\\\n" && echo',
	"cd /tmp 2>/dev/null && echo", // #7883: redirects belong to the shell.
	"cd /tmp extra && echo",
	"cd $HOME && ls",
	'cd "$(pwd)" && ls',
	"cd `pwd` && ls",
	"cd /tmp/*/ && pwd",
	"cd /tmp/? && pwd",
	"cd /tmp/[ab] && pwd",
	"cd /tmp/{a,b} && pwd",
	"cd - && pwd",
	"cd +1 && pwd",
	"cd -1 && pwd",
	"cd ~other/proj && pwd",
	"cd /foo || echo fail",
	"cd /tmp &echo",
	"cd /tmp;; echo ok",
	"cd /tmp;& echo ok",
	"cd && echo",
	"cdx /tmp && ls",
])("leaves %s intact for the shell", command => {
	expect(extractLeadingCdTarget(command)).toBeNull();
});

it.each([
	["bun test extra", "bun", "test extra"],
	['"bun test" fix it', "bun test", "fix it"],
	["'bun test' fix it", "bun test", "fix it"],
	[String.raw`"node -e \"process.exit(0)\"" fix it`, 'node -e "process.exit(0)"', "fix it"],
	["'bun test'\nfix the tests", "bun test", "fix the tests"],
	["bun\ntest", "bun", "test"],
	["bun\r\ntest", "bun", "test"],
	[String.raw`'a\"b' rest`, 'a\\"b', "rest"],
])("reads the first shell word of %s", (input, value, rest) => {
	expect(readShellWord(input)).toEqual({ value, rest });
});

it.each(['"bun test', "'bun test"])("reports unfinished quote in %s", input => {
	expect(readShellWord(input)).toBe("unterminated");
});

it("reports no word for whitespace-only input", () => {
	expect(readShellWord("   ")).toBeUndefined();
});
