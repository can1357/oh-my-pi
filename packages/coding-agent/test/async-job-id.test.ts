import { describe, expect, test } from "bun:test";
import { AsyncJobManager, deriveBashJobSlug, deriveEvalJobSlug, deriveJobSlug, sanitizeJobSlug } from "../src/async";

describe("deriveBashJobSlug", () => {
	test.each([
		{ command: "cargo build --release", expected: "cargo-build" },
		{ command: "cargo nextest run", expected: "cargo-nextest" },
		{ command: "cargo +nightly clippy --workspace", expected: "cargo-clippy" },
		{ command: "bun test packages/coding-agent/test/foo.test.ts", expected: "bun-test" },
		{ command: "bun run check", expected: "bun-check" },
		{ command: "npm run build", expected: "npm-build" },
		{ command: "uv run pytest tests/test_auth.py", expected: "uv-pytest" },
		{ command: "git -C /work/pi status", expected: "git-status" },
		{ command: "gh pr checks 2817 --watch", expected: "gh-pr" },
		{ command: "python3 scripts/benchmark.py --runs 5", expected: "python3-benchmark" },
		{ command: "python3 -m pytest -q", expected: "python3-pytest" },
		{ command: "./scripts/install-tests/run-ci.sh", expected: "run-ci" },
		{ command: "cd packages/coding-agent && RUST_LOG=debug cargo test", expected: "cargo-test" },
		{ command: "set -euo pipefail\nexport FOO=1\npytest -q", expected: "pytest" },
		{ command: "nohup env FOO=1 timeout -s TERM 30s make test", expected: "make-test" },
		{ command: 'bash -lc "cd /tmp && npm run lint"', expected: "npm-lint" },
		{ command: "sleep 2 && echo slow-finished", expected: "sleep" },
		{ command: "sleep 30s", expected: "sleep" },
		{ command: "curl -fsSL https://example.com/install.sh", expected: "curl" },
		{ command: 'echo "hello world" | tee out.log', expected: "echo" },
		{ command: 'for f in *.ts; do wc -l "$f"; done', expected: "sh" },
		{ command: "if true; then echo ok; fi", expected: "sh" },
		{ command: "> /tmp/out cargo check 2>&1", expected: "cargo-check" },
		{ command: "# comment only\ncd /tmp", expected: "bash" },
		{ command: "", expected: "bash" },
	])("derives $expected from $command", ({ command, expected }) => {
		const slug = deriveBashJobSlug(command);
		expect(slug).toBe(expected);
		expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)?$/);
	});
});

describe("deriveEvalJobSlug", () => {
	test("uses title words while skipping stop words and falls back to language", () => {
		expect(deriveEvalJobSlug("Parse the JSON logs", "python")).toBe("parse-json");
		expect(deriveEvalJobSlug("Benchmark", "js")).toBe("benchmark");
		expect(deriveEvalJobSlug(undefined, "python")).toBe("eval-py");
		expect(deriveEvalJobSlug("...", "js")).toBe("eval-js");
	});
});

describe("sanitizeJobSlug and deriveJobSlug", () => {
	test("bounds and normalizes arbitrary slugs to URL/widget-safe 2-token identifiers", () => {
		expect(sanitizeJobSlug("VeryLongFirstSegmentName_SecondLongSegmentName_Third")).toBe(
			"verylongfirsts-secondlongsegm",
		);
		expect(sanitizeJobSlug("///:::")).toBeUndefined();
		expect(deriveJobSlug("eval", "analyze the traces")).toBe("analyze-traces");
		expect(deriveJobSlug("task", "...")).toBe("task");
	});
});

describe("AsyncJobManager slug allocation", () => {
	test("does not burn slugs when overlapping foreground jobs finish in any order", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();

		const id1 = manager.register("bash", "cargo test", () => first.promise, { foreground: true });
		const id2 = manager.register("bash", "cargo test", () => second.promise, { foreground: true });
		expect([id1, id2]).toEqual(["cargo-test", "cargo-test-2"]);

		// First foreground job finishes before the second, which was previously unable to roll back the counter.
		manager.releaseForegroundJob(id1);
		first.resolve("ok");
		await manager.getJob(id1)?.promise;

		// Second gets promoted to background, committing cargo-test-2 to session history.
		expect(manager.backgroundJob(id2)).toBe(true);
		second.resolve("ok");
		await manager.waitForAll();
		manager.evictCompletedJobs();

		// Unexposed id1 is free again; promoted id2 is never recycled.
		const id3 = manager.register("bash", "cargo test", async () => "ok");
		const id4 = manager.register("bash", "cargo test", async () => "ok");
		expect([id3, id4]).toEqual(["cargo-test", "cargo-test-3"]);

		await manager.dispose();
	});

	test("numbers one-word auto slugs from 1 so they never read as a plain word, leaving explicit ids as given", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const auto = [
			manager.register("bash", "sleep 5", async () => "ok"),
			manager.register("bash", "sleep 5", async () => "ok"),
			manager.register("eval", "Test", async () => "ok", { slug: "test" }),
		];
		expect(auto).toEqual(["sleep-1", "sleep-2", "test-1"]);
		expect(manager.register("bash", "make", async () => "ok", { id: "build" })).toBe("build");
		await manager.waitForAll();
		await manager.dispose();
	});

	test("uses options.slug for eval auto-naming and respects explicit restored ids against future auto slugs", async () => {
		const manager = new AsyncJobManager({ retentionMs: 0, onJobComplete: async () => {} });

		// Restored job claims "cargo-build" explicitly, then gets evicted.
		manager.publishFailed("bash", "cargo build", "lost", { id: "cargo-build" });
		manager.evictCompletedJobs();

		// Subsequent auto-named bash job for the same command does not collide with the restored id.
		const autoBash = manager.register("bash", "cargo build --release", async () => "ok");
		expect(autoBash).toBe("cargo-build-2");

		// Explicit slug hint disambiguates across evictions.
		const eval1 = manager.register("eval", "import os", async () => "ok", { slug: "eval-py" });
		await manager.waitForAll();
		const eval2 = manager.register("eval", "import sys", async () => "ok", { slug: "eval-py" });
		expect([eval1, eval2]).toEqual(["eval-py", "eval-py-2"]);

		await manager.dispose();
	});
});
