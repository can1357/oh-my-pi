/**
 * Sandboxed Lean 4 check of a worker's proof of a parent-fixed proposition.
 *
 * The parent supplies the statement at spawn time; the worker supplies only the
 * proof. Both are screened lexically, wrapped in a theorem whose name carries a
 * fresh nonce, and elaborated by `lean --json --stdin` in an offline sandbox
 * with a read-only toolchain. Success requires Lean's own `#print axioms` report
 * for that nonce name, positioned on the line this module wrote, listing only
 * the standard axioms. Nothing the submission prints can satisfy that.
 *
 * Sandbox, first available: an operator image in `OMP_LEAN4_IMAGE` (Docker),
 * bubblewrap on Linux, `sandbox-exec` on macOS. Without one the check fails
 * closed; Lean never runs unsandboxed.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $which, isRecord, parseJsonlLenient, ptree, readBoundedBody, TempDir, truncate } from "@oh-my-pi/pi-utils";
import { ensureLeanToolchain } from "./lean-toolchain";

export interface LeanProofArtifact {
	/** The parent's proposition. */
	statement: string;
	/** The worker's proof term or `by` block. */
	proof: string;
}

/** A way to run `lean --json --stdin` confined: offline, read-only toolchain, writes only to scratch. */
export type LeanSandbox =
	| { kind: "docker"; docker: string; image: string }
	| { kind: "bwrap"; bwrap: string }
	| { kind: "sandbox-exec"; sandboxExec: string };

/** Test seams; production callers pass nothing. */
export interface LeanProofCheckOptions {
	timeoutMs?: number;
	/** Overrides sandbox detection. */
	sandbox?: LeanSandbox;
	/** Overrides the managed toolchain (a directory holding `bin/lean` and `lib/lean`). */
	toolchain?: string;
}

/** Operator-provided, digest-pinned image whose entrypoint can be replaced by `lean`. */
export const LEAN4_IMAGE_ENV = "OMP_LEAN4_IMAGE";
export const LEAN_STATEMENT_MAX_CHARS = 4096;
export const LEAN_PROOF_MAX_CHARS = 16384;
const DEFAULT_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const MAX_DIAGNOSTIC_CHARS = 400;
const LEAN_MEMORY_MB = 2048;

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const REGISTRY = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?";
const IMAGE_DIGEST_REF = new RegExp(`^(?:${REGISTRY}/)?${COMPONENT}(?:/${COMPONENT})*@sha256:[a-f0-9]{64}$`);

const ALLOWED_AXIOMS: Record<string, true> = { propext: true, "Classical.choice": true, "Quot.sound": true };

/** Docker CLI needs these to reach its daemon; nothing else from the host env is forwarded. */
const DOCKER_ENV_KEYS = [
	"PATH",
	"HOME",
	"XDG_RUNTIME_DIR",
	"DOCKER_HOST",
	"DOCKER_CONTEXT",
	"DOCKER_CONFIG",
	"DOCKER_CERT_PATH",
	"DOCKER_TLS_VERIFY",
] as const;

/**
 * Identifier components that open commands, metaprogramming, file access,
 * code execution, trust escapes, or diagnostics output. Matching is per
 * dotted component, so `Foo.sorry` is refused as well.
 */
const FORBIDDEN_WORDS: Record<string, true> = {
	import: true,
	open: true,
	export: true,
	namespace: true,
	section: true,
	end: true,
	universe: true,
	variable: true,
	theorem: true,
	lemma: true,
	def: true,
	example: true,
	abbrev: true,
	instance: true,
	axiom: true,
	axioms: true,
	opaque: true,
	structure: true,
	class: true,
	inductive: true,
	coinductive: true,
	mutual: true,
	where: true,
	deriving: true,
	attribute: true,
	notation: true,
	infix: true,
	infixl: true,
	infixr: true,
	prefix: true,
	postfix: true,
	initialize: true,
	builtin_initialize: true,
	declare_syntax_cat: true,
	register_option: true,
	sorry: true,
	admit: true,
	stop: true,
	native_decide: true,
	include_str: true,
	implemented_by: true,
	extern: true,
	partial: true,
	private: true,
	protected: true,
	noncomputable: true,
	local: true,
	scoped: true,
	omit: true,
	include: true,
	eval: true,
	print: true,
	check: true,
	reduce: true,
	exit: true,
	synth: true,
	trace: true,
	trace_state: true,
	seal: true,
	unseal: true,
	by_elab: true,
	Lean: true,
	IO: true,
};
const FORBIDDEN_PREFIXES = ["unsafe", "run_", "elab", "macro", "syntax", "dbg_", "native_"];

// Lean's own token rules (`isIdFirst`, `isIdRest`, `numberFnAux`). A looser scan would read `0x1sorry` or
// `λsorry` as one harmless identifier where Lean sees a keyword.
const ID_FIRST =
	"A-Za-z_\\u{c0}-\\u{d6}\\u{d8}-\\u{f6}\\u{f8}-\\u{17f}\\u{391}-\\u{39f}\\u{3a1}\\u{3a2}\\u{3a4}-\\u{3a9}\\u{3b1}-\\u{3ba}\\u{3bc}-\\u{3fb}\\u{1f00}-\\u{1ffe}\\u{2100}-\\u{214f}\\u{1d49c}-\\u{1d59f}";
const ID_REST = `${ID_FIRST}0-9'!?\\u{2080}-\\u{2089}\\u{2090}-\\u{209c}\\u{1d62}-\\u{1d6a}\\u{2c7c}`;
const ID_PART = `[${ID_FIRST}][${ID_REST}]*`;
const NUMERAL =
	"0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|[0-9][0-9_]*(?:\\.[0-9][0-9_]*)?(?:\\.?[eE][+-]?[0-9][0-9_]*)?";
/** Tokens the screen inspects; `Σ'` is a symbol, so its prime is not a quote. */
const TOKEN = new RegExp(
	`(?:${NUMERAL})(?<glued>[${ID_FIRST}0-9'])?|Σ'|(?<identifier>${ID_PART}(?:\\.${ID_PART})*)|(?<quote>')|(?<elaborator>(?<=[${ID_REST}])%)|(?<bracket>[()[\\]{}⟨⟩⦃⦄⟦⟧])`,
	"gu",
);
// Controls (tab included), DEL/C1, line/paragraph separators and bidi overrides.
const FORBIDDEN_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
// Strings, quotations, escaped names, commands/array literals, attributes, comments. The option names are
// refused anywhere: `debug.skipKernelTC` lets an unchecked proof report no axioms.
const FORBIDDEN_SEQUENCES = ['"', "`", "«", "»", "#", "@[", "--", "/-", "-/", "set_option", "skipKernelTC"] as const;
const BRACKETS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "⟨": "⟩", "⦃": "⦄", "⟦": "⟧" };

function rejectInput(field: string, reason: string): never {
	throw new Error(`Lean proof rejected: leanProof.${field} ${reason}.`);
}

function screen(field: "statement" | "proof", value: unknown, maxChars: number): string {
	if (typeof value !== "string" || value.trim() === "") rejectInput(field, "must be a nonblank string");
	if (value.length > maxChars) rejectInput(field, `exceeds ${maxChars} characters`);
	if (FORBIDDEN_CONTROL.test(value)) rejectInput(field, "contains control, tab, or bidirectional characters");
	for (const sequence of FORBIDDEN_SEQUENCES) {
		if (value.includes(sequence)) rejectInput(field, `contains forbidden syntax ${JSON.stringify(sequence)}`);
	}
	const stack: string[] = [];
	for (const { groups = {} } of value.matchAll(TOKEN)) {
		const { glued, identifier, quote, elaborator, bracket } = groups;
		// Lean ends the numeral there and reads the rest as a new token, possibly a keyword.
		if (glued) rejectInput(field, "has a numeral glued to a word");
		// Primes may only continue an identifier (`n'`); char literals could hide brackets.
		if (quote) rejectInput(field, "contains a character literal");
		// `name%` is the shape of special elaborators such as `decl_name%`.
		if (elaborator) rejectInput(field, "contains a `%` elaborator");
		if (bracket) {
			const closer = BRACKETS[bracket];
			if (closer) stack.push(closer);
			else if (stack.pop() !== bracket) rejectInput(field, "has unbalanced brackets");
		}
		if (!identifier) continue;
		for (const component of identifier.split(".")) {
			const forbidden =
				Object.hasOwn(FORBIDDEN_WORDS, component) ||
				FORBIDDEN_PREFIXES.some(prefix => component.startsWith(prefix));
			if (forbidden) rejectInput(field, `uses forbidden word ${JSON.stringify(component)}`);
		}
	}
	if (stack.length > 0) rejectInput(field, "has unbalanced brackets");
	return value;
}

/** Why a parent's statement cannot be checked, or undefined when it passes the lexical screen. */
export function screenLeanStatement(statement: string): string | undefined {
	try {
		screen("statement", statement, LEAN_STATEMENT_MAX_CHARS);
		return undefined;
	} catch (error) {
		return (error instanceof Error ? error.message : String(error)).replace("leanProof.statement", "the statement");
	}
}

function resolveImage(image: string): string {
	if (!IMAGE_ID.test(image) && !IMAGE_DIGEST_REF.test(image)) {
		throw new Error(
			`Lean proof check unavailable: ${LEAN4_IMAGE_ENV} must be an immutable sha256:<64 hex> image ID or repository@sha256:<64 hex> digest reference; tags are not accepted.`,
		);
	}
	return image;
}

/** What sandbox detection may consult; production uses the real host. */
export interface LeanSandboxHost {
	platform: NodeJS.Platform;
	env: Record<string, string | undefined>;
	/** Absolute path of an executable from absolute PATH entries, or null. */
	which: (command: string) => string | null;
}

const realHost: LeanSandboxHost = {
	platform: process.platform,
	env: process.env,
	which: command => $which(command, { requireAbsolutePaths: true }),
};

/**
 * Pick the sandbox for a check: the operator's Docker image when `OMP_LEAN4_IMAGE` is set, else
 * bubblewrap on Linux, else `sandbox-exec` on macOS. Throws when none is available, so Lean
 * never runs unconfined.
 */
export function detectLeanSandbox(host: LeanSandboxHost = realHost): LeanSandbox {
	const image = host.env[LEAN4_IMAGE_ENV]?.trim();
	if (image) {
		const pinned = resolveImage(image);
		const docker = host.which("docker");
		if (!docker)
			throw new Error(`Lean proof check unavailable: ${LEAN4_IMAGE_ENV} is set but docker is not on PATH.`);
		return { kind: "docker", docker, image: pinned };
	}
	if (host.platform === "linux") {
		const bwrap = host.which("bwrap");
		if (bwrap) return { kind: "bwrap", bwrap };
		throw new Error(
			`Lean proof check unavailable: no sandbox found. Install bubblewrap (bwrap), or set ${LEAN4_IMAGE_ENV} to a digest-pinned Lean 4 image and install Docker.`,
		);
	}
	if (host.platform === "darwin") {
		const sandboxExec = host.which("sandbox-exec");
		if (sandboxExec) return { kind: "sandbox-exec", sandboxExec };
		throw new Error(
			`Lean proof check unavailable: sandbox-exec not found. Restore /usr/bin/sandbox-exec, or set ${LEAN4_IMAGE_ENV} to a digest-pinned Lean 4 image and install Docker.`,
		);
	}
	throw new Error(
		`Lean proof check unavailable: no local sandbox on ${host.platform}. Set ${LEAN4_IMAGE_ENV} to a digest-pinned Lean 4 image and install Docker.`,
	);
}

function dockerEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of DOCKER_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

function clip(text: string): string {
	return truncate(text.replace(/\s+/g, " ").trim(), MAX_DIAGNOSTIC_CHARS);
}

interface LeanSource {
	text: string;
	name: string;
	reportLine: number;
}

function buildSource(statement: string, proof: string): LeanSource {
	const name = `ompClaim_${randomBytes(16).toString("hex")}`;
	const lines = [
		"set_option autoImplicit false",
		`theorem ${name} : (`,
		...statement.split("\n"),
		") := (",
		...proof.split("\n"),
		")",
		`#print axioms ${name}`,
	];
	return { text: `${lines.join("\n")}\n`, name, reportLine: lines.length };
}

interface LeanMessage {
	severity: string;
	line: number | undefined;
	data: string;
}

function parseMessages(stdout: string): LeanMessage[] {
	const records = parseJsonlLenient<unknown>(stdout, {
		onMalformedRecord: record => {
			throw new Error(`Lean proof check failed: unexpected non-JSON Lean output: ${clip(record)}`);
		},
	});
	return records.map(parsed => {
		if (!isRecord(parsed) || typeof parsed.severity !== "string" || typeof parsed.data !== "string") {
			throw new Error(`Lean proof check failed: unexpected Lean message shape: ${clip(JSON.stringify(parsed))}`);
		}
		const pos = parsed.pos;
		const lineNumber = isRecord(pos) && typeof pos.line === "number" ? pos.line : undefined;
		return { severity: parsed.severity, line: lineNumber, data: parsed.data };
	});
}

/** Accepts only Lean's own axiom report for the nonce theorem, on the line this module wrote. */
function verifyReport(stdout: string, source: LeanSource): void {
	const messages = parseMessages(stdout);
	const error = messages.find(message => message.severity === "error");
	if (error) throw new Error(`Lean proof rejected: ${clip(error.data)}`);
	const reports = messages.filter(message => message.line === source.reportLine);
	if (reports.length !== 1 || reports[0].severity !== "information") {
		throw new Error(
			"Lean proof check failed: Lean did not produce exactly one axiom report for the checked theorem.",
		);
	}
	const data = reports[0].data.trim();
	const quoted = `'${source.name}'`;
	if (data === `${quoted} does not depend on any axioms`) return;
	const prefix = `${quoted} depends on axioms: [`;
	if (!data.startsWith(prefix) || !data.endsWith("]")) {
		throw new Error(`Lean proof check failed: unrecognized axiom report: ${clip(data)}`);
	}
	const axioms = data
		.slice(prefix.length, -1)
		.split(",")
		.map(axiom => axiom.trim())
		.filter(Boolean);
	const extra = axioms.filter(axiom => !Object.hasOwn(ALLOWED_AXIOMS, axiom));
	if (extra.length > 0) throw new Error(`Lean proof rejected: depends on disallowed axioms: ${extra.join(", ")}.`);
}

// Bound host memory too: a small invalid term can produce very large diagnostics.
const MAX_REPORT_BYTES = 1_048_576;

async function readReport(stream: ReadableStream<Uint8Array>): Promise<string> {
	// The child owns cancellation: killing it on abort or timeout ends this stream.
	const body = await readBoundedBody(new Response(stream), MAX_REPORT_BYTES);
	if (body?.truncated) throw new RangeError("Lean output exceeded 1 MiB");
	return body ? new TextDecoder().decode(body.bytes) : "";
}

async function removeContainer(docker: string, name: string, env: Record<string, string>): Promise<void> {
	try {
		await ptree.exec([docker, "rm", "--force", name], {
			env,
			timeout: CLEANUP_TIMEOUT_MS,
			allowNonZero: true,
			allowAbort: true,
		});
	} catch {
		// Best effort: `--rm` also removes the container once its process ends.
	}
}

/** SBPL string literal: the profile is built per run, so paths are quoted rather than passed as parameters. */
function sbplString(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `dir` and each directory above it, up to but excluding the root. */
function ancestorDirs(dir: string): string[] {
	const dirs: string[] = [];
	for (let current = path.dirname(dir); current !== path.dirname(current); current = path.dirname(current)) {
		dirs.push(current);
	}
	return dirs;
}

/**
 * macOS profile: no network, no process creation besides Lean itself, no writes outside the
 * scratch directory, and reads only from an allowlist: the toolchain, the scratch directory, the
 * system libraries, and the devices Lean opens. Lean resolves its own path at startup, so it may
 * list the root and stat (not read or list) the directories above the toolchain.
 */
function sandboxExecProfile(lean: string, toolchain: string, scratch: string): string {
	const ancestors = ancestorDirs(toolchain).map(dir => `(literal ${sbplString(dir)})`);
	return [
		"(version 1)",
		"(allow default)",
		"(deny network*)",
		"(deny process-fork)",
		"(deny process-exec*)",
		`(allow process-exec* (literal ${sbplString(lean)}))`,
		"(deny file-write*)",
		`(allow file-write* (subpath ${sbplString(scratch)}) (literal "/dev/null"))`,
		"(deny file-read*)",
		`(allow file-read* (subpath ${sbplString(toolchain)}) (subpath ${sbplString(scratch)}) (subpath "/usr/lib") (subpath "/System/Library") (literal "/dev/null") (literal "/dev/urandom"))`,
		'(allow file-read-data (literal "/"))',
		`(allow file-read-metadata (literal "/") ${ancestors.join(" ")})`,
	].join("\n");
}

interface LeanRun {
	argv: string[];
	env: Record<string, string>;
	cwd?: string;
	/** Runs after the process ends or fails; never throws. */
	cleanup: () => Promise<void>;
	/** Runs when the process failed, timed out or was aborted; never throws. */
	abandon: () => Promise<void>;
	label: string;
}

async function prepareRun(sandbox: LeanSandbox, toolchain: string | undefined): Promise<LeanRun> {
	const leanArgs = ["--json", "--stdin", `--memory=${LEAN_MEMORY_MB}`];
	if (sandbox.kind === "docker") {
		const env = dockerEnv();
		const containerName = `omp-lean4-${randomBytes(12).toString("hex")}`;
		return {
			label: "docker",
			env,
			cleanup: async () => {},
			abandon: () => removeContainer(sandbox.docker, containerName, env),
			argv: [
				sandbox.docker,
				"run",
				"--rm",
				"--interactive",
				"--pull=never",
				`--name=${containerName}`,
				"--network=none",
				"--ipc=none",
				"--cap-drop=ALL",
				"--security-opt=no-new-privileges",
				"--read-only",
				"--user=65534:65534",
				"--pids-limit=64",
				"--memory=2g",
				"--memory-swap=2g",
				"--cpus=1",
				"--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m",
				"--workdir=/tmp",
				"--no-healthcheck",
				"--entrypoint=lean",
				sandbox.image,
				...leanArgs,
			],
		};
	}
	if (!toolchain) throw new Error("Lean proof check unavailable: no Lean toolchain.");
	if (sandbox.kind === "bwrap") {
		// Fresh namespaces of every kind, including an empty network namespace; the toolchain and
		// system libraries are read-only binds and the only writable path is an in-memory /tmp.
		return {
			label: "bubblewrap",
			env: { PATH: "/usr/bin:/bin" },
			cleanup: async () => {},
			abandon: async () => {},
			argv: [
				sandbox.bwrap,
				"--unshare-all",
				"--die-with-parent",
				"--new-session",
				"--clearenv",
				"--cap-drop",
				"ALL",
				"--ro-bind",
				"/usr",
				"/usr",
				"--ro-bind-try",
				"/lib",
				"/lib",
				"--ro-bind-try",
				"/lib64",
				"/lib64",
				"--ro-bind-try",
				"/lib32",
				"/lib32",
				"--ro-bind",
				toolchain,
				"/lean",
				"--tmpfs",
				"/tmp",
				"--proc",
				"/proc",
				"--dev",
				"/dev",
				"--chdir",
				"/tmp",
				"--setenv",
				"HOME",
				"/tmp",
				"/lean/bin/lean",
				...leanArgs,
			],
		};
	}
	const temp = await TempDir.create("omp-lean-");
	try {
		const scratch = await fs.realpath(temp.path());
		const realToolchain = await fs.realpath(toolchain);
		const lean = path.join(realToolchain, "bin", "lean");
		return {
			label: "sandbox-exec",
			env: { PATH: "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch },
			cwd: scratch,
			cleanup: () => temp[Symbol.asyncDispose](),
			abandon: async () => {},
			argv: [sandbox.sandboxExec, "-p", sandboxExecProfile(lean, realToolchain, scratch), lean, ...leanArgs],
		};
	} catch (error) {
		await temp[Symbol.asyncDispose]();
		throw error;
	}
}

/**
 * Type-checks the parent's `statement` with the worker's `proof` in a sandboxed Lean 4 run.
 * Resolves only after Lean itself confirmed the theorem with standard axioms; throws a
 * descriptive Error otherwise (invalid input, no sandbox, toolchain failure, timeout, abort,
 * Lean error, or disallowed axioms).
 */
export async function checkLeanProof(
	artifact: LeanProofArtifact,
	signal?: AbortSignal,
	options: LeanProofCheckOptions = {},
): Promise<void> {
	const statement = screen("statement", artifact?.statement, LEAN_STATEMENT_MAX_CHARS);
	const proof = screen("proof", artifact?.proof, LEAN_PROOF_MAX_CHARS);
	const sandbox = options.sandbox ?? detectLeanSandbox();
	if (signal?.aborted) throw new Error("Lean proof check aborted before start.");
	let toolchain = options.toolchain;
	if (sandbox.kind !== "docker" && !toolchain) {
		try {
			toolchain = await ensureLeanToolchain({ signal });
		} catch (error) {
			if (signal?.aborted) throw new Error("Lean proof check aborted.", { cause: error });
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Lean proof check unavailable: ${message}`, { cause: error });
		}
	}

	const source = buildSource(statement, proof);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const run = await prepareRun(sandbox, toolchain);
	let result: Pick<ptree.ExecResult, "stdout" | "stderr" | "exitCode">;
	try {
		using child = ptree.spawn(run.argv, {
			env: run.env,
			cwd: run.cwd,
			stdin: Buffer.from(source.text),
			signal,
			timeout: timeoutMs,
		});
		const [exitCode, stdout] = await Promise.all([child.exited, readReport(child.stdout)]);
		result = { exitCode, stdout, stderr: child.peekStderr() };
	} catch (error) {
		await run.abandon();
		if (error instanceof ptree.TimeoutError) {
			throw new Error(`Lean proof check timed out after ${timeoutMs}ms.`, { cause: error });
		}
		if (error instanceof ptree.AbortError) throw new Error("Lean proof check aborted.", { cause: error });
		if (error instanceof RangeError) throw new Error(`Lean proof check failed: ${error.message}`, { cause: error });
		throw new Error(`Lean proof check unavailable: could not run ${run.label}: ${clip(String(error))}`, {
			cause: error,
		});
	} finally {
		await run.cleanup();
	}

	if (sandbox.kind === "docker" && (result.exitCode === 125 || result.exitCode === 126 || result.exitCode === 127)) {
		throw new Error(
			`Lean proof check unavailable: docker could not start lean from ${LEAN4_IMAGE_ENV} (exit ${result.exitCode}; images are never pulled): ${clip(result.stderr)}`,
		);
	}
	if (result.exitCode !== 0 && result.stdout.trim() === "") {
		throw new Error(
			`Lean proof check unavailable: ${run.label} could not start lean (exit ${result.exitCode}): ${clip(result.stderr)}`,
		);
	}
	verifyReport(result.stdout, source);
	if (result.exitCode !== 0) {
		throw new Error(`Lean proof check failed: lean exited with ${result.exitCode}: ${clip(result.stderr)}`);
	}
}
