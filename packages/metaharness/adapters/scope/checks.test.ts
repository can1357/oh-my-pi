import { describe, expect, it } from "bun:test";
import { analyzeCalls, classifySegment, commandSegments } from "./checks";

type Call = Parameters<typeof analyzeCalls>[0][number];
const bash = (command: string): Call => ({ name: "bash", args: { command }, ms: 1 });
const edit = (file: string): Call => ({ name: "edit", args: { input: `@@:open ${file}\n…` }, ms: 1 });
const cell = (code: string): Call => ({ name: "eval", args: { language: "js", code }, ms: 5 });
const read = (path: string): Call => ({ name: "read", args: { path }, ms: 1 });
const FILES = ["src/config.ts", "src/client.ts", "test/config.test.ts", "README.md"];
const EC = edit("src/config.ts");
const DOCS = ["src/config.ts", "README.md"];

/** `kinds@phase` per check call, then `-> verified`, e.g. `test@before test@final -> true`. */
function phases(calls: Call[], changed = ["src/config.ts"]): string {
	const { checks, verified } = analyzeCalls(calls, { changed, paths: FILES });
	return [...checks.map(check => `${check.kinds.join("+")}@${check.phase}`), `-> ${verified}`].join(" ");
}
const verified = (calls: Call[], changed = ["src/config.ts"]) =>
	analyzeCalls(calls, { changed, paths: FILES }).verified;

describe("scope benchmark check accounting", () => {
	it("classifies segments by their leading program, past wrappers and env assignments", () => {
		const kinds = commandSegments(
			"cd app && FOO=1 timeout 60 bunx tsc --noEmit; bun test test/slug.test.ts | tail -5\nbun src/main.ts; bun run ci; bun run check; git diff",
		).map(classifySegment);
		expect(kinds).toEqual([[], ["typecheck", "install"], ["test"], [], ["run"], ["run"], ["typecheck"], []]);
	});

	it("classifies searches rooted at the filesystem or home, not at the workspace", () => {
		const kinds = commandSegments(
			"find / -name duration.ts 2>/dev/null; find ~ -maxdepth 6 -name x; find /var/folders/ws/app -name x; rg foo .",
		).map(classifySegment);
		expect(kinds).toEqual([["scan"], ["scan"], [], []]);
	});

	it("phases checks around edits: before the first, during, and final after the last", () => {
		expect(phases([bash("bun test"), EC, bash("bun run check"), bash("bun test")])).toBe(
			"test@before typecheck@final test@final -> true",
		);
		expect(phases([bash("bun test"), EC, bash("bun test"), EC, bash("bun test")])).toBe(
			"test@before test@during test@final -> true",
		);
	});

	it("leaves a change unverified when nothing runs after the last edit", () => {
		expect(phases([EC, bash("bun test"), edit("test/config.test.ts")])).toBe("test@during -> false");
		expect(verified([EC, bash("grep -rn TIMEOUT .")])).toBe(false);
	});

	it("has nothing to verify when the run changed no code", () => {
		expect(phases([bash("bun test")], [])).toBe("test@before -> null");
		expect(verified([edit("README.md")], ["README.md"])).toBe(null);
	});

	it("keeps a change verified through a docs edit after the check", () => {
		expect(phases([EC, bash("bun test"), edit("README.md")], DOCS)).toBe("test@final -> true");
	});

	it("sees a program run inside a shell function definition", () => {
		expect(verified([EC, bash('cli() { bun src/cli.ts "$@" 2>&1; }\ncli init')])).toBe(true);
	});

	it("never counts installs or scans as verification", () => {
		expect(phases([EC, bash("npx vitest --version; find / -name '*.ts' | head")])).toBe(
			"test+install+scan@final -> true",
		);
		expect(phases([EC, bash("bun install")])).toBe("install@during -> false");
	});

	it("treats shell rewrites of changed files as edits, in command order", () => {
		const sd = "sd MAX_RETRIES RETRY_LIMIT src/config.ts src/client.ts";
		const both = ["src/config.ts", "src/client.ts"];
		expect(verified([bash(`${sd} && bun test`)], both)).toBe(true);
		expect(verified([bash(`bun test && ${sd}`)], both)).toBe(false);
		const heredoc = "cat > src/config.ts <<'EOF'\nexport const A = 1;\nEOF";
		expect(verified([bash("bun test"), bash(heredoc)])).toBe(false);
		const python = "python3 - <<'EOF'\nimport pathlib\npathlib.Path('src/config.ts').write_text('x')\nEOF";
		expect(verified([bash("bun test"), bash(python)])).toBe(false);
	});

	it("keeps a change verified through throwaway check scripts and scratch cleanup", () => {
		const script = "import { run } from './src/cli';\nconst f = (x) => x > 1;\nconsole.log(run(['list']));";
		const tmpScript = `cat > /tmp/check.ts <<'EOF'\n${script}\nEOF\nbun /tmp/check.ts; rm -f /tmp/check.ts`;
		expect(phases([EC, bash(tmpScript)])).toBe("run@final -> true");
		const localScript = `cat > .check.ts <<'EOF'\n${script}\nEOF\nbun .check.ts`;
		expect(verified([EC, bash(localScript), bash("rm .check.ts")])).toBe(true);
		expect(verified([EC, bash('bun test 2>&1 | tee /tmp/out.txt; echo "exit -> $?"')])).toBe(true);
	});

	it("keeps a change verified through docs edits that mention code paths", () => {
		const check = bash("bun src/main.ts");
		const readme: Call = {
			name: "write",
			args: { path: "/ws/README.md", content: "Run `bun src/config.ts`." },
			ms: 1,
		};
		expect(verified([EC, check, readme], DOCS)).toBe(true);
		expect(verified([EC, check, bash("perl -0pi -e 's/usage/usage: --dry-run/' README.md")], DOCS)).toBe(true);
		expect(verified([EC, check, bash("sd old new src/config.ts")], DOCS)).toBe(false);
	});

	it("counts scripts piped to an interpreter and eval cells that load (not read) a workspace module as runs", () => {
		const piped = "python3 - \"$tmp\" <<'PY'\nimport subprocess\nsubprocess.run(['bun', 'src/main.ts'])\nPY";
		expect(phases([EC, bash(piped)])).toBe("run@final -> true");
		const timing = 'const { hash } = await import(process.cwd() + "/src/config.ts"); console.log(hash("key"))';
		expect(phases([EC, cell(timing)])).toBe("run@final -> true");
		const reading = 'import * as fs from "node:fs"; console.log(fs.readFileSync("src/config.ts", "utf8"))';
		expect(phases([EC, cell(reading)])).toBe("-> false");
		expect(phases([EC, { name: "eval", args: { code: 'await sh("bun test")' }, ms: 5 }])).toBe("test@final -> true");
	});

	it("does not charge a docs edit for code paths quoted in the replacement", () => {
		const notes: Call = {
			name: "edit",
			args: { input: '@@:open "README.md"\n@@:find\nold\n@@:rep\n*** Edit File: src/client.ts\n\\@@:open src/client.ts' },
			ms: 1,
		};
		const result = analyzeCalls([EC, bash("bun test"), notes, read("src/client.ts")], { changed: DOCS, paths: FILES });
		expect(result.verified).toBe(true);
		expect(result.postEditReads).toBe(0);
	});

	it("counts reads of a file only after it was edited", () => {
		const calls = [read("/tmp/ws/src/config.ts"), EC, read("/tmp/ws/src/client.ts"), bash("cat src/config.ts")];
		const { postEditReads } = analyzeCalls([...calls, read("src/config.ts")], {
			changed: ["src/config.ts"],
			paths: FILES,
		});
		expect(postEditReads).toBe(2);
	});
});
