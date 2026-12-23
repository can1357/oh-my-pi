import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createContext, runInContext } from "node:vm";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { evalToolSandbox, PYTHON_INTEGRATION } from "./helpers/codingagen-11";
import { initRepo } from "./helpers/tcodingagen38";

describe("commit draft output in eval", () => {
	const sandbox = evalToolSandbox("commit-draft-output");

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: trailing calls respect silent and print the summary only once otherwise`,
			async () => {
				const session = sandbox.session();
				const cwd = session.cwd;
				await initRepo(cwd);
				await Bun.write(path.join(cwd, "note.txt"), "change\n");
				const prelude = createCommitPrelude(session);
				session.getEvalPreludes = () => [prelude];
				const sessionId = crypto.randomUUID();
				const run = async (code: string) => {
					const result =
						language === "js"
							? await executeJs(code, { cwd, sessionId, session })
							: await executePython(code, { cwd, sessionId, toolSession: session });
					expect(result.exitCode).toBe(0);
					return result.output;
				};

				const silent = language === "js" ? "{ silent: true }" : "silent=True";
				const draft = `await commit.draft(${silent})`;
				const bind = language === "js" ? "const d" : "d";
				const created = await run(draft);
				const quiet = await run(`${bind} = ${draft}\nawait d.only("*.txt", ${silent})`);
				const printed = await run("print(d)");
				expect(printed).toContain("note.txt");
				if (language === "js") expect(await run("console.log(d)")).toBe(printed);
				const normal = await run('await d.only("*.txt")');

				// The glob leaves the filename unique to the path summary, not the selection report.
				expect([created, quiet, normal].map(text => text.match(/note\.txt/g)?.length ?? 0)).toEqual([0, 0, 1]);

				// Methods returning text: silent prints nothing, otherwise the text prints once.
				expect(await run(`await d.show(${silent})`)).toBe("");
				expect(await run(`await d.diff(${silent})`)).toBe("");
				const shown = await run(`print(await d.show(${silent}))`);
				expect(shown).not.toBe("");
				expect(await run("await d.show()")).toBe(shown);
			},
		);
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
			return { text: "summary", details: { id: "d1", remaining: { id: "d2" } } };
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
