import { describe, expect, it } from "bun:test";
import { type StatusFace, statusFace } from "../../src/ui/tools/eval-status";

const targetText = (face: StatusFace): string => face.target.map(run => run.t).join("");

describe("statusFace", () => {
	it("splits a prelude call into its callee and arguments, parentheses inside strings included", () => {
		const face = statusFace({ op: "commit", detail: 'commit.commit("perf(ui): reused blocks")' });
		expect(face.verb).toBe("commit.commit");
		expect(face.target).toEqual([{ t: '"perf(ui): reused blocks"', ink: "string" }]);
	});

	it("keeps a call chain whole under the op", () => {
		const face = statusFace({ op: "ratchet", detail: 'ratchet("release").gate() → approved' });
		expect(face.verb).toBe("ratchet");
		expect(targetText(face)).toBe('ratchet("release").gate() → approved');
	});

	it("marks commit change ids as chips after the path", () => {
		const face = statusFace({ op: "commit", detail: "commit.take(src/a.ts 4a 24b)" });
		expect(face.target.map(run => run.ink)).toEqual(["path", "text", "chip", "text", "chip"]);
	});

	it("reads a non-zero exit as a failure without repeating the output as its message", () => {
		const face = statusFace({ op: "run", cmd: "false", code: 1, output: "boom", hasError: true, error: "boom" });
		expect(face.failed).toBe(true);
		expect(face.error).toBeUndefined();
		expect(face.facts).toEqual([{ t: "exit 1", tone: "error" }]);
		expect(face.preview?.text).toBe("boom");
	});

	it("reads a timed-out command as a timeout, not an error message", () => {
		const face = statusFace({ op: "run", cmd: "sleep 600", output: "", hasError: true, error: "timed out" });
		expect(face.error).toBeUndefined();
		expect(face.facts).toEqual([{ t: "timed out", tone: "warning" }]);
	});

	it("reads a tool command run in sh() by its mode, not as the tool's own op", () => {
		const face = statusFace({ op: "read", mode: "help", code: 0 });
		expect(targetText(face)).toBe("--help");
		expect(face.preview).toBeUndefined();
	});

	it("drops the size of a failed read", () => {
		const face = statusFace({ op: "read", path: "src/missing.ts", chars: 0, hasError: true, error: "ENOENT" });
		expect(face.error).toBe("ENOENT");
		expect(face.facts).toEqual([]);
	});

	it("counts the names a capped list leaves out", () => {
		const face = statusFace({ op: "glob", pattern: "**/*.ts", count: 31, matches: ["a.ts", "b.ts"] });
		expect(face.items).toEqual({ names: ["a.ts", "b.ts"], paths: true, more: 29 });
	});

	it("reads an unset env var as unset", () => {
		const face = statusFace({ op: "env", action: "get", key: "CI", value: null });
		expect(face.facts).toEqual([{ t: "unset" }]);
	});

	it("shows an unknown op's scalar fields as facts", () => {
		const face = statusFace({ op: "git_status", branch: "main", staged: 2 });
		expect(face.facts.map(fact => fact.t)).toEqual(["branch main", "staged 2"]);
	});
});
