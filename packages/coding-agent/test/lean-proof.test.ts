import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkLeanProof, detectLeanSandbox, LEAN4_IMAGE_ENV, type LeanSandboxHost } from "../src/lean-proof";

const HEX = "0123456789abcdef".repeat(4);
const IMAGE = `ghcr.io/leanprover/lean4@sha256:${HEX}`;
const TOY = { statement: "∀ n : Nat, n + 0 = n", proof: "by intro n; rfl" };

type FakeMode =
	| "ok"
	| "standard-axioms"
	| "sorry-axiom"
	| "lean-error"
	| "forged-line"
	| "wrong-name"
	| "duplicate-report"
	| "excess-output"
	| "silent"
	| "plain-text"
	| "nonzero-with-report"
	| "image-missing"
	| "hang";

// Stands in for the docker CLI: records argv and stdin, then answers like `lean --json --stdin`.
const FAKE_DOCKER = (log: string, mode: FakeMode) => `#!${process.execPath}
import * as fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "rm") process.exit(0);
const input = await Bun.stdin.text();
fs.writeFileSync(${JSON.stringify(`${log}.stdin`)}, input);
const lines = input.split("\\n");
const index = lines.findIndex(line => line.startsWith("#print axioms "));
const name = lines[index].slice("#print axioms ".length);
const reportLine = index + 1;
const emit = (severity, line, data) =>
	console.log(JSON.stringify({ severity, pos: { line, column: 0 }, fileName: "<stdin>", data }));
const clean = "'" + name + "' does not depend on any axioms";
switch (${JSON.stringify(mode)}) {
	case "ok":
		emit("information", reportLine, clean);
		break;
	case "standard-axioms":
		emit("information", reportLine, "'" + name + "' depends on axioms: [propext, Classical.choice, Quot.sound]");
		break;
	case "sorry-axiom":
		emit("warning", 2, "declaration uses 'sorry'");
		emit("information", reportLine, "'" + name + "' depends on axioms: [sorryAx]");
		break;
	case "lean-error":
		emit("error", 3, "type mismatch");
		emit("information", reportLine, clean);
		process.exit(1);
	case "forged-line":
		emit("information", reportLine - 1, clean);
		break;
	case "wrong-name":
		emit("information", reportLine, "'ompClaim_forged' does not depend on any axioms");
		break;
	case "duplicate-report":
		emit("information", reportLine, clean);
		emit("information", reportLine, clean);
		break;
	case "excess-output":
		emit("information", 2, "x".repeat(1_048_576));
		emit("information", reportLine, clean);
		break;
	case "silent":
		break;
	case "plain-text":
		console.log(clean);
		break;
	case "nonzero-with-report":
		emit("information", reportLine, clean);
		process.exit(1);
	case "image-missing":
		console.error("Unable to find image locally");
		process.exit(125);
	case "hang":
		await Bun.sleep(60_000);
}
`;

let dir: string;

function fakeDocker(mode: FakeMode): {
	sandbox: { kind: "docker"; docker: string; image: string };
	calls: () => string[][];
	stdin: () => string;
	stdinWritten: () => Promise<void>;
} {
	const log = path.join(dir, `docker-${mode}.log`);
	const docker = path.join(dir, `docker-${mode}.ts`);
	fs.writeFileSync(docker, FAKE_DOCKER(log, mode), { mode: 0o755 });
	return {
		sandbox: { kind: "docker", docker, image: IMAGE },
		calls: () =>
			fs.existsSync(log)
				? fs
						.readFileSync(log, "utf8")
						.split("\n")
						.filter(Boolean)
						.map(line => JSON.parse(line) as string[])
				: [],
		stdin: () => fs.readFileSync(`${log}.stdin`, "utf8"),
		// Resolves once the fake CLI has consumed the Lean source, i.e. the check is in flight.
		stdinWritten: () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			const watcher = fs.watch(dir, () => {
				if (!fs.existsSync(`${log}.stdin`)) return;
				watcher.close();
				resolve();
			});
			return promise;
		},
	};
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "lean-proof-test-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("checkLeanProof sandbox invocation", () => {
	it("accepts the toy theorem only through a locked-down, never-pulling docker run of lean on stdin", async () => {
		const fake = fakeDocker("ok");
		await checkLeanProof(TOY, undefined, { sandbox: fake.sandbox });

		const [run] = fake.calls();
		expect(run.slice(0, 4)).toEqual(["run", "--rm", "--interactive", "--pull=never"]);
		for (const flag of [
			"--network=none",
			"--cap-drop=ALL",
			"--security-opt=no-new-privileges",
			"--read-only",
			"--user=65534:65534",
			"--entrypoint=lean",
		]) {
			expect(run).toContain(flag);
		}
		expect(run.slice(-4)).toEqual([IMAGE, "--json", "--stdin", "--memory=2048"]);
		expect(run.some(arg => /^(?:-v|--volume|--mount|--privileged|--env|-e|--env-file)\b/.test(arg))).toBe(false);

		const source = fake.stdin();
		expect(source).toContain(`(\n${TOY.statement}\n) := (\n${TOY.proof}\n)`);
		expect(source.trimEnd().split("\n").at(-1)).toMatch(/^#print axioms ompClaim_[0-9a-f]{32}$/);
	});

	it("uses a fresh theorem name per check so a report cannot be replayed", async () => {
		const fake = fakeDocker("ok");
		await checkLeanProof(TOY, undefined, { sandbox: fake.sandbox });
		const first = fake.stdin();
		await checkLeanProof(TOY, undefined, { sandbox: fake.sandbox });
		expect(fake.stdin()).not.toBe(first);
	});

	it("accepts the standard classical axioms", async () => {
		const fake = fakeDocker("standard-axioms");
		await expect(checkLeanProof(TOY, undefined, { sandbox: fake.sandbox })).resolves.toBeUndefined();
	});

	it.each([
		["sorry-axiom", /disallowed axioms: sorryAx/],
		["lean-error", /rejected: type mismatch/],
		["forged-line", /exactly one axiom report/],
		["wrong-name", /unrecognized axiom report/],
		["duplicate-report", /exactly one axiom report/],
		["excess-output", /output exceeded/],
		["silent", /exactly one axiom report/],
		["plain-text", /non-JSON/],
		["nonzero-with-report", /lean exited with 1/],
	] as const)("refuses success when Lean output is %s", async (mode, message) => {
		const fake = fakeDocker(mode);
		await expect(checkLeanProof(TOY, undefined, { sandbox: fake.sandbox })).rejects.toThrow(message);
	});
});

describe("checkLeanProof local sandboxes", () => {
	it("runs the managed toolchain under bubblewrap with no network and a read-only toolchain", async () => {
		const fake = fakeDocker("ok");
		const toolchain = path.join(dir, "toolchain");
		await checkLeanProof(TOY, undefined, { sandbox: { kind: "bwrap", bwrap: fake.sandbox.docker }, toolchain });

		const [run] = fake.calls();
		expect(run.slice(0, 5)).toEqual([
			"--unshare-all",
			"--die-with-parent",
			"--new-session",
			"--clearenv",
			"--cap-drop",
		]);
		const bind = run.indexOf(toolchain);
		expect(run[bind - 1]).toBe("--ro-bind");
		expect(run.some(arg => arg === "--bind" || arg === "--share-net" || arg === "--dev-bind")).toBe(false);
		expect(run.slice(-4)).toEqual(["/lean/bin/lean", "--json", "--stdin", "--memory=2048"]);
	});

	it("runs the managed toolchain under sandbox-exec reading only allowlisted paths", async () => {
		const fake = fakeDocker("ok");
		fs.mkdirSync(path.join(dir, "toolchain"));
		const toolchain = fs.realpathSync(path.join(dir, "toolchain"));
		await checkLeanProof(TOY, undefined, {
			sandbox: { kind: "sandbox-exec", sandboxExec: fake.sandbox.docker },
			toolchain,
		});

		const [run] = fake.calls();
		const lean = path.join(toolchain, "bin", "lean");
		expect(run[0]).toBe("-p");
		expect(run.slice(2)).toEqual([lean, "--json", "--stdin", "--memory=2048"]);
		const rules = run[1].split("\n");
		const reads = rules.filter(rule => rule.includes("file-read"));
		const scratch = /\(allow file-write\* \(subpath "([^"]+)"\)/.exec(run[1])?.[1];
		expect(scratch).toStartWith("/");
		const ancestors: string[] = [];
		for (let up = path.dirname(toolchain); up !== "/"; up = path.dirname(up)) ancestors.push(`(literal "${up}")`);
		// Nothing else, home included, is readable; only the toolchain's ancestors may be stat'ed.
		expect(reads).toEqual([
			"(deny file-read*)",
			`(allow file-read* (subpath "${toolchain}") (subpath "${scratch}") (subpath "/usr/lib") (subpath "/System/Library") (literal "/dev/null") (literal "/dev/urandom"))`,
			'(allow file-read-data (literal "/"))',
			`(allow file-read-metadata (literal "/") ${ancestors.join(" ")})`,
		]);
		expect(rules).toContain("(deny network*)");
		expect(rules).toContain(`(allow process-exec* (literal "${lean}"))`);
	});
	it("removes the sandbox-exec scratch directory when the run cannot be prepared", async () => {
		const fake = fakeDocker("ok");
		const scratches = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("omp-lean-"));
		const before = scratches();
		await expect(
			checkLeanProof(TOY, undefined, {
				sandbox: { kind: "sandbox-exec", sandboxExec: fake.sandbox.docker },
				toolchain: path.join(dir, "missing-toolchain"),
			}),
		).rejects.toThrow();
		expect(fake.calls()).toEqual([]);
		expect(scratches()).toEqual(before);
	});
});

describe("Lean sandbox detection", () => {
	const host = (platform: NodeJS.Platform, found: string[], env: Record<string, string> = {}): LeanSandboxHost => ({
		platform,
		env,
		which: command => (found.includes(command) ? `/usr/bin/${command}` : null),
	});

	it.each([
		["linux", "bwrap", { kind: "bwrap", bwrap: "/usr/bin/bwrap" }],
		["darwin", "sandbox-exec", { kind: "sandbox-exec", sandboxExec: "/usr/bin/sandbox-exec" }],
	] as const)("uses the %s sandbox when no image is configured", (platform, tool, expected) => {
		expect(detectLeanSandbox(host(platform, [tool, "docker"]))).toEqual(expected);
	});

	it("prefers the operator's pinned Docker image over a local sandbox", () => {
		expect(detectLeanSandbox(host("linux", ["bwrap", "docker"], { [LEAN4_IMAGE_ENV]: IMAGE }))).toEqual({
			kind: "docker",
			docker: "/usr/bin/docker",
			image: IMAGE,
		});
	});

	it.each([
		["linux", [], /Install bubblewrap/],
		["darwin", [], /sandbox-exec not found/],
		["win32", ["docker"], /no local sandbox on win32/],
	] as const)("fails closed on %s without a sandbox", async (platform, found, message) => {
		expect(() => detectLeanSandbox(host(platform, [...found]))).toThrow(message);
	});

	it("fails closed when the configured image is set but docker is missing, without falling back", () => {
		expect(() => detectLeanSandbox(host("linux", ["bwrap"], { [LEAN4_IMAGE_ENV]: IMAGE }))).toThrow(
			/docker is not on PATH/,
		);
	});

	it.each([
		"leanprover/lean4:v4.15.0",
		"lean4",
		"lean4@sha256:abc",
		`sha256:${HEX.toUpperCase()}`,
		`lean4:v4@sha256:${HEX}`,
		`--privileged@sha256:${HEX}`,
		`lean4@sha256:${HEX} --privileged`,
		`/host/path@sha256:${HEX}`,
	])("refuses mutable or malformed image %p", image => {
		expect(() => detectLeanSandbox(host("linux", ["bwrap", "docker"], { [LEAN4_IMAGE_ENV]: image }))).toThrow(
			/immutable/,
		);
	});

	it.each([`sha256:${HEX}`, `localhost:5000/team/lean4@sha256:${HEX}`])("accepts pinned image %p", image => {
		expect(detectLeanSandbox(host("linux", ["docker"], { [LEAN4_IMAGE_ENV]: image }))).toMatchObject({ image });
	});

	it("reports an image that is not present locally as unavailable", async () => {
		const fake = fakeDocker("image-missing");
		await expect(checkLeanProof(TOY, undefined, { sandbox: fake.sandbox })).rejects.toThrow(
			/unavailable.*never pulled.*Unable to find image/,
		);
	});

	it("reports a sandbox binary that cannot run as unavailable", async () => {
		const sandbox = { kind: "docker", docker: path.join(dir, "no-docker"), image: IMAGE } as const;
		await expect(checkLeanProof(TOY, undefined, { sandbox })).rejects.toThrow(/unavailable/);
	});
});

describe("checkLeanProof cancellation", () => {
	// Real deadline: the timeout kills an actual child process, which fake timers cannot drive.
	it("times out and force-removes the named container", async () => {
		const fake = fakeDocker("hang");
		const started = Date.now();
		await expect(checkLeanProof(TOY, undefined, { sandbox: fake.sandbox, timeoutMs: 300 })).rejects.toThrow(
			/timed out after 300ms/,
		);
		expect(Date.now() - started).toBeLessThan(10_000);
		const [run, cleanup] = fake.calls();
		const name = run.find(arg => arg.startsWith("--name="))!.slice("--name=".length);
		expect(cleanup).toEqual(["rm", "--force", name]);
	});

	it("aborts on signal and force-removes the named container", async () => {
		const fake = fakeDocker("hang");
		const controller = new AbortController();
		const inFlight = fake.stdinWritten();
		const check = checkLeanProof(TOY, controller.signal, { sandbox: fake.sandbox });
		await inFlight;
		controller.abort();
		await expect(check).rejects.toThrow(/aborted/);
		const [run, cleanup] = fake.calls();
		const name = run.find(arg => arg.startsWith("--name="))!.slice("--name=".length);
		expect(cleanup).toEqual(["rm", "--force", name]);
	});

	it("does not start when already aborted", async () => {
		const fake = fakeDocker("ok");
		await expect(checkLeanProof(TOY, AbortSignal.abort(), { sandbox: fake.sandbox })).rejects.toThrow(/aborted/);
		expect(fake.calls()).toEqual([]);
	});
});

describe("checkLeanProof input screening", () => {
	it.each([
		["statement", "True) := trivial\n#eval 1\ntheorem x : (True", /forbidden syntax "#"/],
		["statement", "True) := trivial\ntheorem x : (True", /unbalanced brackets/],
		["proof", "by run_tac pure ()", /forbidden word "run_tac"/],
		["proof", "sorry", /forbidden word "sorry"/],
		["proof", "by exact Foo.sorry", /forbidden word "sorry"/],
		["proof", "by native_decide", /forbidden word "native_decide"/],
		["proof", "by admit", /forbidden word "admit"/],
		["statement", "open Nat in ∀ n : Nat, n + 0 = n", /forbidden word "open"/],
		["proof", "set_option maxHeartbeats 0 in by intro n; rfl", /forbidden syntax "set_option"/],
		["proof", 'by exact include_str "/etc/passwd"', /forbidden syntax/],
		["proof", "by exact decl_name%", /elaborator/],
		["proof", "by intro n; rfl -- )", /forbidden syntax "--"/],
		["proof", "by /- ) -/ intro n; rfl", /forbidden syntax/],
		["proof", "by exact ')'", /character literal/],
		["proof", "by exact «weird)»", /forbidden syntax/],
		["proof", "by exact `(term)", /forbidden syntax/],
		["proof", "@[simp] by rfl", /forbidden syntax "@\["/],
		["proof", "by\tintro n; rfl", /control/],
		["proof", "by intro n\u202e; rfl", /control/],
		["proof", "by elab_rules", /forbidden word "elab_rules"/],
		["proof", "by exact (unsafeCast 0)", /forbidden word "unsafeCast"/],
		["proof", "by iterate 0x1set_option debug.skipKernelTC true in decide +kernel", /forbidden syntax "set_option"/],
		["proof", "by iterate 0b1set_option debug.skipKernelTC true in decide +kernel", /forbidden syntax "set_option"/],
		["proof", "by iterate 0o1set_option debug.skipKernelTC true in decide +kernel", /forbidden syntax "set_option"/],
		// Lean ends a numeral, symbol or character literal before the word glued to it, so the word is a keyword.
		["proof", "by iterate 0x1run_tac pure ()", /numeral glued/],
		["proof", "by iterate 0X_1native_decide", /numeral glued/],
		["proof", "by iterate 0b1native_decide", /numeral glued/],
		["proof", "by iterate 0b12native_decide", /numeral glued/],
		["proof", "by iterate 0o1native_decide", /numeral glued/],
		["proof", "f 1e5sorry", /numeral glued/],
		["proof", "f 1.e5sorry", /numeral glued/],
		["proof", "f 1'a'sorry", /numeral glued/],
		["proof", "f !'a'sorry", /character literal/],
		["proof", "λsorry => 1", /forbidden word "sorry"/],
		["proof", "x¹sorry", /forbidden word "sorry"/],
		["statement", "   ", /nonblank/],
		["proof", "x".repeat(16385), /exceeds/],
	] as const)("rejects %s %p before docker runs", async (field, text, message) => {
		const fake = fakeDocker("ok");
		const artifact = { ...TOY, [field]: text };
		await expect(checkLeanProof(artifact, undefined, { sandbox: fake.sandbox })).rejects.toThrow(message);
		expect(fake.calls()).toEqual([]);
	});

	it("allows primes, anonymous constructors, modulo, and multi-line tactic proofs", async () => {
		const fake = fakeDocker("ok");
		await checkLeanProof(
			{ statement: "∀ n' : Nat, ∃ m, m = n' % 2 + 0", proof: "by\n  intro n'\n  exact ⟨n' % 2, by rfl⟩" },
			undefined,
			{ sandbox: fake.sandbox },
		);
		expect(fake.calls()).toHaveLength(1);
	});

	it.each([
		"by exact ⟨0xdead_beef, 0b1010, 0o17, 1_000, 1.5e-3, 2E5⟩",
		"fun h₁' => ⟨h₁'.1.symm, h₁'.2.1.trans h₁'.2.2⟩",
		"λx => (x : Σ' n : Nat, n = 0).2",
	])("allows numerals, projections, and symbols next to words in %p", async proof => {
		const fake = fakeDocker("ok");
		await checkLeanProof({ ...TOY, proof }, undefined, { sandbox: fake.sandbox });
		expect(fake.calls()).toHaveLength(1);
	});
});
