import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createContext, runInContext } from "node:vm";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { evalToolSandbox, PYTHON_INTEGRATION } from "./helpers/codingagen-11";
import { git, initRepo } from "./helpers/tcodingagen38";

describe("commit draft output in eval", () => {
	const sandbox = evalToolSandbox("commit-draft-output");
	const start = async (language: "js" | "py") => {
		const session = sandbox.session();
		const cwd = session.cwd;
		await initRepo(cwd);
		const prelude = createCommitPrelude(session);
		session.getEvalPreludes = () => [prelude];
		const sessionId = crypto.randomUUID();
		const run = async (code: string, onChunk?: (chunk: string) => void) => {
			const result =
				language === "js"
					? await executeJs(code, { cwd, sessionId, session, onChunk })
					: await executePython(code, { cwd, sessionId, toolSession: session });
			expect(result.exitCode).toBe(0);
			return result.output;
		};
		return { cwd, run };
	};

	for (const language of ["js", "py"] as const) {
		const integration = it.skipIf(language === "py" && !PYTHON_INTEGRATION);
		const silent = language === "js" ? "{ silent: true }" : "silent=True";
		const draft = `await commit.draft(${silent})`;
		const declare = language === "js" ? "const " : "";

		integration(`${language}: trailing calls respect silent and print the summary only once otherwise`, async () => {
			const { cwd, run } = await start(language);
			await Bun.write(path.join(cwd, "note.txt"), "change\n");
			await Bun.write(path.join(cwd, "plan.txt"), "one\ntwo\nthree\nfour\n");

			const created = await run(draft);
			const quiet = await run(`${declare}d = ${draft}\nawait d.only("*.txt", ${silent})`);
			const normal = await run('await d.only("*.txt")');
			// The glob leaves the filename unique to the path summary, not the selection report.
			expect([created, quiet, normal].map(text => text.match(/note\.txt/g)?.length ?? 0)).toEqual([0, 0, 1]);

			expect(await run(`await d.take("note.txt", ${silent})\nawait d.take("plan.txt", ${silent})`)).toBe("");
			const printed = await run("print(d)");
			expect(printed).toMatch(/^HEAD /);
			expect(printed).toContain("✓ note.txt");
			expect(printed).toContain("✓ plan.txt");
			if (language === "js") expect(await run("console.log(d)")).toBe(printed);

			for (const [expression, receipt] of [
				['await d.drop("note.txt")', /^Deselected /],
				['await d.only("note.txt")', /^Deselected /],
				['await d.take("note.txt")', /^Selected /],
			] as const) {
				const result = await run(expression);
				expect(result).toMatch(receipt);
				expect(await run("print(d)")).toBe(result.slice(result.indexOf("\n") + 1));
			}

			// Methods returning text: silent prints nothing, otherwise the text prints once.
			expect(await run(`await d.show(${silent})`)).toBe("");
			expect(await run(`await d.diff(${silent})`)).toBe("");
			const shown = await run(`print(await d.show(${silent}))`);
			expect(shown).not.toBe("");
			expect(await run("await d.show()")).toBe(shown);
		});

		it.skipIf(process.platform === "win32" || (language === "py" && !PYTHON_INTEGRATION))(
			`${language}: prints and returns passing hook stdout and stderr`,
			async () => {
				const { cwd, run } = await start(language);
				await git(cwd, ["config", "core.hooksPath", ".git/hooks"]);
				const hook = path.join(cwd, ".git", "hooks", "pre-commit");
				const output = "stdout: 1 warning in note.txt\nstderr: 1 warning in note.txt";
				await Bun.write(
					hook,
					"#!/bin/sh\necho 'stdout: 1 warning in note.txt'\necho 'stderr: 1 warning in note.txt' >&2\n",
				);
				await fs.chmod(hook, 0o755);
				await Bun.write(path.join(cwd, "note.txt"), "change\n");
				await run(`${declare}d = ${draft}\nawait d.take("note.txt", ${silent})`);

				const text = await run(`${declare}receipt = await d.commit("feat: add note")`);
				expect(text).toContain(`${output}\n\nRemaining:`);
				const field = language === "js" ? "receipt.hookOutput" : "receipt['hookOutput']";
				expect(await run(`print(${field})`)).toContain(output);
				expect(await git(cwd, ["show", "HEAD:note.txt"])).toBe("change\n");
			},
		);

		integration(`${language}: printing a committed draft shows only what remains`, async () => {
			const { cwd, run } = await start(language);
			await Bun.write(path.join(cwd, "note.txt"), "note\n");
			await Bun.write(path.join(cwd, "leftover.txt"), "left over\n");
			await run(`${declare}d = ${draft}\nawait d.take("note.txt", ${silent})`);

			const text = await run(`${declare}receipt = await d.commit("feat: add note")`);
			expect(text).toContain("] feat: add note\n");
			const [, summary] = text.split("\nRemaining:\n");
			expect(summary).toContain("leftover.txt");
			expect(await run("print(d)")).toBe(summary);

			const inspect =
				language === "js"
					? "print(JSON.stringify({ receipt, details: d.details() }))"
					: "import json\nprint(json.dumps({'receipt': receipt, 'details': d.details()}))";
			const sha = (await git(cwd, ["rev-parse", "HEAD"])).trim();
			const remaining = { id: expect.any(String), head: sha, scope: ["Main"] };
			const values: unknown = JSON.parse(await run(inspect));
			expect(values).toEqual({
				receipt: {
					sha,
					parent: null,
					subject: "feat: add note",
					paths: ["note.txt"],
					indexNotes: [],
					hookOutput: "",
					remaining,
				},
				details: remaining,
			});

			// Without a journal the leftover may be the agent's, so a reword must say it leaves it out.
			const amend = language === "js" ? "{ amend: true, allowEmpty: true }" : "amend=True, allow_empty=True";
			expect(await run(`await d.commit("feat: reworded", ${amend})`)).toContain("message only, no changes added");
		});

		integration(`${language}: a draft after moving into another repository needs an absolute repo`, async () => {
			const { cwd, run } = await start(language);
			const other = path.join(cwd, "other");
			await fs.mkdir(path.join(cwd, "sub"));
			await fs.mkdir(other);
			await initRepo(other);
			await Bun.write(path.join(cwd, "session.txt"), "session\n");
			await Bun.write(path.join(other, "moved.txt"), "moved\n");
			const chdir = (dir: string) =>
				language === "js" ? `process.chdir(${JSON.stringify(dir)})` : `import os; os.chdir(${JSON.stringify(dir)})`;
			const from = (repo: string) =>
				language === "js" ? `{ repo: ${JSON.stringify(repo)} }` : `repo=${JSON.stringify(repo)}`;

			const refusal = (args: string) => {
				const attempt = `await commit.draft(${args})`;
				const caught =
					language === "js"
						? `try { ${attempt} } catch (error) { print(error.message) }`
						: `try:\n    ${attempt}\nexcept RuntimeError as error:\n    print(error)`;
				return run(`${chdir(other)}\n${caught}`);
			};
			const fromOther = `${await fs.realpath(other)} from `;

			for (const args of ["", from("."), from("missing")]) {
				const text = await refusal(args);
				expect(text).toContain(`${await fs.realpath(cwd)} from ${cwd}, ${fromOther}`);
				expect(text).toContain("absolute `repo`");
			}
			expect(await run(`${chdir(other)}\nawait commit.draft(${from(other)})`)).toContain("moved.txt");
			expect(await run(`${chdir(path.join(cwd, "sub"))}\nawait commit.draft()`)).toContain("session.txt");
			expect(await run(`${chdir(path.join(cwd, "sub"))}\nawait commit.draft(${from("other")})`)).toContain(
				"moved.txt",
			);

			if (language === "js") {
				// While a cell that moved waits, the next one starts in `other`; moving there itself still counts.
				const moved = Promise.withResolvers<void>();
				const hold = `${chdir(other)}\nglobalThis.gate = Promise.withResolvers();\nprint("moved");\nawait gate.promise;`;
				const waiting = run(hold, () => moved.resolve());
				await moved.promise;
				const drafting = `try { await commit.draft() } catch (error) { print(error.message) } finally { gate.resolve() }`;
				expect(await run(`${chdir(other)}\n${drafting}`)).toContain("absolute `repo`");
				await waiting;
			}

			// A session directory outside any repository.
			await fs.rm(path.join(cwd, ".git"), { recursive: true });
			expect(await refusal("")).toContain(`${cwd} (not inside a git repository) from ${cwd}, ${fromOther}`);
		});
	}
});

/** The shipped JS facade, wired to a host that records every call it receives and answers `diff` with `diff`. */
function facade(diff: unknown = "patch") {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({}),
	};
	const calls: unknown[] = [];
	const printed: unknown[] = [];
	const context = createContext({
		__omp_log__: (_level: string, text: unknown) => {
			printed.push(text);
		},
		__omp_skip_echo__: (value: unknown) => value,
		__omp_prelude__: async (_name: string, parameters: { action: string }) => {
			calls.push(parameters);
			if (parameters.action === "diff") return diff;
			const text = "summary";
			if (parameters.action === "draft") return { text, details: { id: "d1" } };
			if (parameters.action === "commit") {
				return { text, details: { summary: text, receipt: { remaining: { id: "d2" } } } };
			}
			return { text, details: { summary: text } };
		},
	});
	runInContext(createCommitPrelude(session).javascript, context);
	const run = (code: string): Promise<unknown> => runInContext(`(async () => { ${code} })()`, context);
	return { calls, printed, run };
}

describe("commit JavaScript facade", () => {
	it("rejects option names it does not know instead of dropping them", async () => {
		const { calls, run } = facade();

		// A misnamed option must not silently draft the session's own checkout (#19440).
		await expect(run(`await commit.draft({ cwd: "../ws" })`)).rejects.toThrow(
			'draft(): unknown option "cwd"; expected agents, repo, silent',
		);
		expect(calls).toEqual([]);

		await run(`globalThis.d = await commit.draft({ repo: "../ws", agents: "self" })`);
		expect(calls).toEqual([{ action: "draft", agents: "self", repo: "../ws" }]);

		await expect(run(`await d.commit("fix: x", { no_verify: true })`)).rejects.toThrow(
			'commit(): unknown option "no_verify"; expected body, fixes, amend, noVerify, allowEmpty, silent',
		);
		await expect(run(`await d.take("a.ts", { unit: ["1a"] })`)).rejects.toThrow('take(): unknown option "unit"');
		expect(calls).toHaveLength(1);
	});

	it("accepts the documented positional arguments", async () => {
		const { calls, run } = facade();

		await run(`globalThis.d = await commit.draft("ParserFix", { repo: "../ws" })`);
		await run(`await d.only("a.ts", "b.ts", { silent: true })`);
		await run(`await d.only(["c.ts", "d.ts"])`);
		await run(`await d.take("a.ts", "2a", 3)`);
		await run(`await d.drop("a.ts", { units: ["1b"] })`);
		await run(`await d.commit("fix: x", ["- body"], { fixes: 12 })`);
		await run(`await d.commit("ci: rerun pipeline", { allowEmpty: true })`);
		expect(calls).toEqual([
			{ action: "draft", agents: "ParserFix", repo: "../ws" },
			{ action: "only", draft: "d1", globs: ["a.ts", "b.ts"] },
			{ action: "only", draft: "d1", globs: ["c.ts", "d.ts"] },
			{ action: "take", draft: "d1", path: "a.ts", units: ["2a", "3"] },
			{ action: "drop", draft: "d1", path: "a.ts", units: ["1b"] },
			{ action: "commit", draft: "d1", subject: "fix: x", body: ["- body"], fixes: [12] },
			{ action: "commit", draft: "d2", subject: "ci: rerun pipeline", allowEmpty: true },
		]);

		await expect(run(`await d.commit("fix: x", ["- a"], { body: ["- b"] })`)).rejects.toThrow(
			"commit(): body given both positionally and as an option",
		);
		await expect(run(`await d.take("a.ts", "1a", { units: ["2a"] })`)).rejects.toThrow(
			"take(): units given both positionally and as an option",
		);
		await expect(run(`await d.show("a.ts", "b.ts")`)).rejects.toThrow("show() takes at most 1 positional argument");
		expect(calls).toHaveLength(7);
	});

	it("returns the patch from diff(), also when a long line printed as a word row", async () => {
		// The bridge hands over bare text when the print is the patch itself.
		const plain = facade("-old\n+new\n");
		await plain.run(`globalThis.d = await commit.draft()`);
		expect(await plain.run(`return await d.diff()`)).toBe("-old\n+new\n");

		const folded = facade({ text: "!…[-old-]{+new+}…\n", details: { patch: "-long old\n+long new\n" } });
		await folded.run(`globalThis.d = await commit.draft()`);
		expect(await folded.run(`return await d.diff()`)).toBe("-long old\n+long new\n");
		expect(folded.printed.at(-1)).toBe("!…[-old-]{+new+}…\n");
	});
});
