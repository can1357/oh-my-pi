import { describe, expect, it } from "bun:test";
import {
	extractHeredocCommandSubstitutions,
	extractLeadingCdTarget,
	lexShellCommand,
	readShellWord,
	shellLexOptionsForShell,
	splitShellHeredocs,
	tokenizeShellSegments,
} from "@oh-my-pi/pi-coding-agent/tools/shell-tokenize";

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

it("keeps ANSI-C strings and comments whole so a rewriter reassembles the exact input", () => {
	// The anonymizer rewrites words from `raw`: an escaped quote inside `$'...'` or a
	// quote/operator inside a `#` comment must not move a word boundary.
	const command = "printf $'a\\'b; c' ; echo ok # it's; x\nsudo whoami";
	const tokens = lexShellCommand(command);
	expect(tokens.map(token => token.raw).join("")).toBe(command);
	expect(tokens.filter(token => token.kind === "word").map(token => token.raw)).toEqual([
		"printf",
		"$'a\\'b; c'",
		"echo",
		"ok",
		"#",
		"it's;",
		"x",
		"sudo",
		"whoami",
	]);
});

describe("tokenizeShellSegments", () => {
	it("keeps a multiline ANSI-C string open as one word, then splits", () => {
		// `$'...\'` stays open across newlines: the escaped quote does not
		// close it. `echo AFTER` is string CONTENT, like bash prints it; the
		// contract's fix is that it is no longer read as the closing quote,
		// so the segment after the string is `echo REACHED`, not the payload.
		// Probed against bash: one printf, then `echo REACHED`.
		const command = "printf $'prefix \\'\necho AFTER\n' ; echo REACHED";
		expect(tokenizeShellSegments(command)).toEqual([
			["printf", "$prefix \\'\necho AFTER\n"],
			["echo", "REACHED"],
		]);
	});

	it("closes a plain quoted string on the first apostrophe", () => {
		// A backslash is literal inside plain quotes: nothing is escaped.
		const command = "echo 'a\\b'; echo NEXT";
		expect(tokenizeShellSegments(command)).toEqual([
			["echo", "a\\b"],
			["echo", "NEXT"],
		]);
	});

	it("closes an ANSI-C string at its own closing quote, one line later", () => {
		const command = "printf $'a\\'b\n' ; echo REACHED";
		expect(tokenizeShellSegments(command)).toEqual([
			["printf", "$a\\'b\n"],
			["echo", "REACHED"],
		]);
	});

	it("treats a quoted apostrophe after a bare word as plain quoting", () => {
		// The sensory trap: `x '...'` is a plain string; only `$'...'` escapes.
		const command = "echo x'not ansi'; echo REACHED";
		expect(tokenizeShellSegments(command)).toEqual([
			["echo", "xnot ansi"],
			["echo", "REACHED"],
		]);
	});

	it("keeps a command after an escaped dollar that only looks ANSI-C", () => {
		// Codex review: `\$'` is NOT an ANSI-C opener; the dollar is escaped,
		// so the string is plain and closes at the FIRST apostrophe. The
		// `; sudo whoami` after it must split into its own segment. Probed
		// against bash: `$a\` printed, then sudo runs.
		const command = "echo \\$'a\\'; sudo whoami";
		expect(tokenizeShellSegments(command)).toEqual([
			["echo", "$a\\"],
			["sudo", "whoami"],
		]);
	});

	it("opens an ANSI-C string after an escaped backslash, then splits at the semicolon", () => {
		// `\\` is one literal backslash, so the dollar after it is live and `$'a\'X'`
		// is one ANSI-C string. The `; sudo whoami` that follows must be its own
		// segment, or a `sudo *` deny rule never sees it.
		const command = "echo \\\\$'a\\'X' ; sudo whoami";
		expect(tokenizeShellSegments(command)).toEqual([
			["echo", "\\$a\\'X"],
			["sudo", "whoami"],
		]);
	});

	it("keeps a # after an escaped space as text, so the next command still splits", () => {
		// `foo\ #` is one word (`foo #`): the `#` does not start a word, so no comment
		// swallows the `; sudo whoami` that bash then runs.
		const command = "echo foo\\ #; sudo whoami";
		expect(tokenizeShellSegments(command)).toEqual([
			["echo", "foo #"],
			["sudo", "whoami"],
		]);
	});

	it("reads a dollar-single-quote string as plain quoting when ANSI-C quoting is off", () => {
		// dash: `$'a\\'` is a literal dollar and the word `a\\`, so the semicolon after it splits.
		expect(tokenizeShellSegments("echo $'a\\'; sudo whoami", { ansiC: false })).toEqual([
			["echo", "$a\\"],
			["sudo", "whoami"],
		]);
		expect(tokenizeShellSegments("echo $'a\\'; sudo whoami")).toEqual([["echo", "$a\\'; sudo whoami"]]);
	});

	it("starts no comment at a hash when comments are off", () => {
		expect(tokenizeShellSegments("echo @(#); sudo whoami", { comments: false })).toEqual([
			["echo", "@"],
			["#"],
			["sudo", "whoami"],
		]);
	});

	it("does not open a quote inside a comment and excludes comment words from segments", () => {
		// Codex review: a `#` comment runs to end of line and the `$'\'`
		// inside it opens nothing, so `sudo whoami` on the next line stays a
		// command of its own, and comment words are never mistaken for executable commands.
		const command = "echo ok # $'\\'\nsudo whoami";
		expect(tokenizeShellSegments(command)).toEqual([
			["echo", "ok"],
			["sudo", "whoami"],
		]);
		expect(tokenizeShellSegments("# read the docs\nprintf ok")).toEqual([["printf", "ok"]]);
		const commentWords = lexShellCommand("# read the docs\nprintf ok").filter(t => t.kind === "word");
		expect(commentWords.map(t => [t.value, Boolean(t.comment)])).toEqual([
			["#", true],
			["read", true],
			["the", true],
			["docs", true],
			["printf", false],
			["ok", false],
		]);
	});

	it("splits heredoc bodies out of code chunks without being fooled by quoted delimiters", () => {
		const command = "wc -c <<EOF\n$'\\'\nEOF\nread file";
		const parts = splitShellHeredocs(command);
		expect(parts.map(p => p.text).join("\n")).toBe(command);
		const codeSegments = parts.filter(p => p.kind === "code").flatMap(p => tokenizeShellSegments(p.text));
		expect(codeSegments).toEqual([
			["wc", "-c", "<<EOF"],
			["read", "file"],
		]);

		// Quoted `<<EOF` is plain text, not a heredoc opener (single-line and multi-line).
		const quoted = 'echo "<<EOF"\nread file';
		expect(splitShellHeredocs(quoted)).toEqual([{ kind: "code", text: quoted }]);
		const multilineQuoted = "echo 'example:\n<<EOF\n'\nread file";
		const multilineParts = splitShellHeredocs(multilineQuoted);
		expect(multilineParts).toEqual([{ kind: "code", text: multilineQuoted }]);
		expect(tokenizeShellSegments(multilineParts[0]!.text)).toEqual([
			["echo", "example:\n<<EOF\n"],
			["read", "file"],
		]);

		// Complete delimiter words (including hyphens) close the heredoc rather than matching only a prefix.
		const hyphenDelim = "cat <<END-TEXT\nhello\nEND-TEXT\nread file";
		const hyphenParts = splitShellHeredocs(hyphenDelim);
		expect(hyphenParts.map(p => p.text).join("\n")).toBe(hyphenDelim);
		expect(hyphenParts.filter(p => p.kind === "code").flatMap(p => tokenizeShellSegments(p.text))).toEqual([
			["cat", "<<END-TEXT"],
			["read", "file"],
		]);

		// Unquoted heredocs mark quoted=false and expose $(...) substitutions; quoted delimiters mark quoted=true.
		const unquotedSubst = "cat <<EOF\n$(read file)\nEOF";
		const unquotedParts = splitShellHeredocs(unquotedSubst);
		const body = unquotedParts.find(p => p.kind === "heredoc" && !p.delimiter);
		expect(body?.kind === "heredoc" && body.quoted).toBe(false);
		expect(body ? extractHeredocCommandSubstitutions(body.text) : []).toEqual(["read file"]);

		const quotedSubst = "cat <<'EOF'\n$(read file)\nEOF";
		const quotedBody = splitShellHeredocs(quotedSubst).find(p => p.kind === "heredoc" && !p.delimiter);
		expect(quotedBody?.kind === "heredoc" && quotedBody.quoted).toBe(true);
	});

	it("disables ANSI-C quoting for shells that lack it", () => {
		expect(shellLexOptionsForShell("/bin/dash")).toEqual({ ansiC: false });
		expect(shellLexOptionsForShell("C:\\Windows\\System32\\cmd.exe")).toEqual({ ansiC: false });
		expect(shellLexOptionsForShell("/bin/bash")).toEqual({});
		expect(shellLexOptionsForShell("/bin/zsh")).toEqual({});
	});
});
