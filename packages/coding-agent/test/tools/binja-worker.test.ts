// Binary Ninja integration uses a staged ELF and a headless license, never user databases.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { $ } from "bun";
import { binjaPythonDir, locateBinjaInstall } from "@oh-my-pi/pi-coding-agent/binja/install";
import { BINJA_PROBE, BINJA_PROBE_TIMEOUT_MS, buildBinjaEnv } from "@oh-my-pi/pi-coding-agent/binja/runtime";
import { DISASM_BACKENDS, type WorkerRuntime } from "@oh-my-pi/pi-coding-agent/disasm/backend";
import type { DatabaseLocation } from "@oh-my-pi/pi-coding-agent/disasm/store";
import { DisasmWorker, type WorkerRequestOptions } from "@oh-my-pi/pi-coding-agent/disasm/supervisor";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { acquireFileLock, TempDir } from "@oh-my-pi/pi-utils";
import { waitFor } from "../fixtures/daemon-harness";

const BACKEND = DISASM_BACKENDS.binja;
/** A small dynamically linked ELF: analysis takes well under a second. */
const INPUT = "/bin/true";
const TEST_TIMEOUT_MS = 120_000;

function isElf(file: string): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch {
		return false;
	}
	try {
		const magic = Buffer.alloc(4);
		return fs.readSync(fd, magic, 0, 4, 0) === 4 && magic.toString("latin1") === "\x7fELF";
	} finally {
		fs.closeSync(fd);
	}
}

/** Interpreter and environment that start Binary Ninja headless on this host, if any. */
function headlessRuntime(): WorkerRuntime | undefined {
	const installDir = locateBinjaInstall(undefined);
	const pythonPath = Bun.which("python3");
	if (!installDir || !pythonPath || !isElf(INPUT)) return undefined;
	const env = buildBinjaEnv(process.env, binjaPythonDir(installDir));
	// Synchronous because the suite is skipped or not while this file loads, and bounded so that a
	// licence that never answers skips the suite instead of hanging test collection.
	const probe = Bun.spawnSync([pythonPath, "-c", BINJA_PROBE], {
		env,
		stdout: "ignore",
		stderr: "ignore",
		timeout: BINJA_PROBE_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	return probe.exitCode === 0 ? { pythonPath, env } : undefined;
}

const runtime = headlessRuntime();
const isRoot = process.getuid?.() === 0;
/** Builds the shared-library fixture; the import test is skipped without it. */
const cc = Bun.which("cc");
const cxx = Bun.which("c++");
/** Its Thumb code reaches imports through veneers; the test that needs one is skipped without it. */
const armCc = Bun.which("arm-linux-gnueabihf-gcc");

interface ExecResult {
	output: string;
	value: string | null;
	error: string | null;
}

describe.skipIf(!runtime)("Binary Ninja worker", () => {
	let tmp: TempDir;
	let live: DisasmWorker[];
	let endpoints: number;

	beforeEach(() => {
		tmp = TempDir.createSync("omp-binja-worker-test-");
		live = [];
		endpoints = 0;
	});

	afterEach(async () => {
		for (const worker of live) {
			if (worker.running) await worker.kill();
			// The supervisor finishes its exit handling a moment after the process is gone and removes
			// the endpoint last; it exposes no promise for that. Deleting the directory under it leaves
			// part of the tree behind.
			const { endpoint } = worker.state();
			await waitFor(() => !fs.existsSync(endpoint), `the supervisor to clean up ${endpoint}`);
		}
		// A test may have left its store directory read-only.
		for (const entry of fs.readdirSync(tmp.path(), { withFileTypes: true })) {
			if (entry.isDirectory()) fs.chmodSync(path.join(tmp.path(), entry.name), 0o755);
		}
		await tmp.remove();
	});

	/** A managed store directory holding the staged input, as `prepareStoreDir` leaves it. */
	function stageInput(source: string = INPUT): string {
		const dir = tmp.join("store");
		fs.mkdirSync(dir);
		fs.copyFileSync(source, path.join(dir, path.basename(source)));
		return dir;
	}

	function storeLocation(dir: string, isNew: boolean, source: string = INPUT): DatabaseLocation {
		const stagedPath = path.join(dir, path.basename(source));
		return {
			id: "test-true",
			dir,
			sourcePath: source,
			stagedPath,
			kind: "store",
			openPath: isNew ? stagedPath : BACKEND.databaseName(stagedPath),
			isNew,
			lockTarget: path.join(dir, "db"),
		};
	}

	async function buildLibrary(): Promise<string> {
		if (!cc) throw new Error("no C compiler on PATH");
		const src = tmp.join("src");
		await Bun.write(path.join(src, "dep.c"), "int dep_fn(int x) { return x * 3; }\n");
		await Bun.write(path.join(src, "dep.map"), "DEP_1 { global: dep_fn; local: *; };\n");
		// This translation unit's static dep_fn cannot satisfy fix.c's import.
		await Bun.write(
			path.join(src, "local.c"),
			`static int dep_fn(int x) { return x - 3; }
int local_use(int x) { return dep_fn(x); }
`,
		);
		await Bun.write(
			path.join(src, "fix.c"),
			`#include <stdio.h>
int dep_fn(int);
int helper(int x) { return x + 41; }
int api(const char *s) { return helper(dep_fn(puts(s))); }
`,
		);
		for (const name of ["direct", "tail"]) {
			await Bun.write(
				path.join(src, `${name}.c`),
				`#include <stdio.h>\nint ${name}(const char *s) { return puts(s); }\n`,
			);
		}
		// The import slot is reached by a call from direct and by a bare jump from tail.
		await $`${cc} -shared -fPIC -O0 -Wl,--version-script=dep.map -o libdep.so dep.c`.cwd(src).quiet();
		await $`${cc} -c -fPIC -O0 fix.c local.c`.cwd(src).quiet();
		await $`${cc} -c -fPIC -O0 -fno-plt -o direct.o direct.c`.cwd(src).quiet();
		await $`${cc} -c -fPIC -O2 -fno-plt -fcf-protection=none -o tail.o tail.c`.cwd(src).quiet();
		await $`${cc} -shared -o libfix.so fix.o local.o direct.o tail.o -L. -ldep`.cwd(src).quiet();
		return path.join(src, "libfix.so");
	}

	function inPlaceLocation(database: string): DatabaseLocation {
		return {
			id: "test-inplace",
			dir: path.dirname(database),
			sourcePath: database,
			stagedPath: database,
			kind: "inplace",
			openPath: database,
			isNew: false,
			lockTarget: database,
		};
	}

	/** Spawn the real worker script for `loc` under the real supervisor; the caller opens it. */
	async function spawn(loc: DatabaseLocation): Promise<DisasmWorker> {
		if (!runtime) throw new Error("no headless Binary Ninja runtime");
		const lock = await acquireFileLock(loc.lockTarget);
		const n = ++endpoints;
		let worker: DisasmWorker;
		try {
			worker = await DisasmWorker.spawn(BACKEND, loc, runtime, lock, {
				endpoint: tmp.join(`worker-${n}.sock`),
				logPath: tmp.join(`worker-${n}.log`),
			});
		} catch (error) {
			lock.release();
			throw error;
		}
		live.push(worker);
		return worker;
	}

	async function open(loc: DatabaseLocation): Promise<DisasmWorker> {
		const worker = await spawn(loc);
		await worker.open(loc);
		return worker;
	}

	async function store(source = INPUT) {
		const dir = stageInput(source);
		const start = storeLocation(dir, true, source);
		return { dir, worker: await open(start), reopen: () => open(storeLocation(dir, false, source)) };
	}

	async function finish(worker: DisasmWorker, save = false) {
		await worker.close({ save });
		expect(await worker.exited).toBe(0);
	}

	async function view(worker: DisasmWorker, kind: string, target?: string): Promise<string> {
		return (await worker.request<{ text: string }>("view", { kind, target })).text;
	}

	function exec(worker: DisasmWorker, code: string, options?: WorkerRequestOptions): Promise<ExecResult> {
		return worker.request<ExecResult>("exec", { code }, options);
	}

	/** Names starting with `omp_` that the database currently gives its functions, by address. */
	async function ompFunctions(worker: DisasmWorker): Promise<string | null> {
		return (await exec(worker, "[name for _, name in functions('^omp_')]")).value;
	}

	function unnamedFunctions(overview: string): [string, string][] {
		const functions = Array.from(
			overview.matchAll(/^ {2}0x([0-9a-f]+) +\d+ {2}(sub_[0-9a-f]+)$/gm),
			(m): [string, string] => [m[1], m[2]],
		);
		if (functions.length < 2) throw new Error(`${INPUT} needs two unnamed functions`);
		return functions;
	}

	async function digest(file = INPUT): Promise<string> {
		return new Bun.CryptoHasher("sha256").update(await Bun.file(file).bytes()).digest("hex");
	}

	it(
		"serves and persists edits; rolls back failed or interrupted execs",
		async () => {
			const staged = await store();
			const { dir } = staged;
			let { worker } = staged;

			// The store holds the published `<name>.bndb` and no half-written file.
			expect(worker.idbPath).toBe(path.join(dir, "true.bndb"));
			expect(
				fs
					.readdirSync(dir)
					.filter(name => name !== "db.lock")
					.sort(),
			).toEqual(["true", "true.bndb"]);
			expect(worker.needsSave).toBe(false);

			const sha256 = await digest();
			const overview = await view(worker, "overview");
			expect(overview).toContain(`sha256 ${sha256}`);
			const [edited, untouched] = unnamedFunctions(overview);
			if (!edited || !untouched) throw new Error(`${INPUT} has no unnamed functions to edit`);
			const dataStart = /^ {2}\.data 0x([0-9a-f]+)-/m.exec(overview)?.[1];
			if (!dataStart) throw new Error(`${INPUT} has no .data section`);

			// Views: the pointer-called import is a callee of the entry point and an import.
			const entry = await view(worker, "pseudocode", "_start");
			expect(entry).toMatch(/^\/\/ _start @ 0x[0-9a-f]+-0x[0-9a-f]+\n/);
			expect(entry).toContain("__libc_start_main(");
			expect((await exec(worker, "callees('_start')")).value).toBe("['__libc_start_main']");
			expect(await view(worker, "imports")).toMatch(/^0x[0-9a-f]+ {2}__libc_start_main$/m);
			expect(await view(worker, "xrefs", "__libc_start_main")).toMatch(/^0x[0-9a-f]+ {2}CALL {2}in _start$/m);
			const strings = await view(worker, "strings");
			expect(strings).toMatch(/^0x[0-9a-f]+ {2}"\/lib[^"]*\/ld-[^"]+"$/m);
			// Binary Ninja also finds "strings" in instruction bytes; the view lists none, and the
			// overview counts what the view lists.
			const inCode = "[hex(ea) for ea, _ in strings() if bv.get_functions_containing(ea)]";
			expect((await exec(worker, inCode)).value).toBe("[]");
			expect(overview).toContain(`, ${strings.split("\n").length} strings\n`);
			// The lazy-binding stub jumps through a GOT slot that reads 0 in the file: not a callee.
			const unresolvable = `missing = []
for ea, _ in functions():
    for callee in callees(ea):
        try:
            resolve(callee)
        except LookupError:
            missing.append(callee)
missing`;
			expect((await exec(worker, unresolvable)).value).toBe("[]");
			expect(await view(worker, "exports")).toMatch(/^0x[0-9a-f]+ {2}_start$/m);
			const entryAsm = await view(worker, "asm", "_start");
			const entryAddresses = [...new Set([...entryAsm.matchAll(/^0x([0-9a-f]+) {2}\S/gm)].map(m => m[1]))];
			expect(entryAsm.split("\n").length).toBe([...entryAsm.matchAll(/^0x[0-9a-f]+ {2}\S/gm)].length);

			// Each mutation answers with its result and reads back.
			expect(await worker.request("rename", { target: edited[1], name: "omp_kept" })).toEqual({
				ea: `0x${edited[0]}`,
				old: edited[1],
				new: "omp_kept",
			});
			expect(worker.needsSave).toBe(true);
			expect(await worker.request("comment", { target: "omp_kept", text: "omp note", repeatable: true })).toEqual({
				ea: `0x${edited[0]}`,
			});
			const prototype = { target: "omp_kept", decl: "int omp_kept(int a, char *b);" };
			expect(await worker.request("set_type", prototype)).toEqual({
				ea: `0x${edited[0]}`,
				type: "int32_t omp_kept(int32_t a, char* b)",
			});
			// A data type at a function start is refused instead of being silently dropped.
			await expect(worker.request("set_type", { target: "omp_kept", decl: "int" })).rejects.toThrow(
				/function prototype/,
			);
			const data = `0x${dataStart}`;
			await expect(worker.request("set_type", { target: data, decl: "int bogus(int)" })).rejects.toThrow(
				/not a function start/,
			);
			await worker.request("set_type", { target: data, decl: "int (*)(int)" });
			expect((await exec(worker, `resolve('data_${dataStart}') == ${data}`)).value).toBe("True");
			expect((await exec(worker, `name_of('${edited[1]}') == name_of('0x${edited[0]}')`)).value).toBe("True");
			expect(await worker.request("set_type", { target: data, decl: "uint32_t" })).toEqual({
				ea: data,
				type: "uint32_t",
			});
			expect(await worker.request("rename", { target: data, name: "omp_global" })).toEqual({
				ea: data,
				old: "",
				new: "omp_global",
			});
			const inside = entryAddresses[1];
			if (!inside) throw new Error("_start has a single instruction");
			for (const [method, params] of [
				["set_type", { decl: "int wrong(int)" }],
				["rename", { name: "wrong" }],
			] as const) {
				await expect(worker.request(method, { target: `0x${inside}`, ...params })).rejects.toThrow(
					/function start 0x/,
				);
			}
			expect((await exec(worker, `bv.get_data_var_at(0x${inside}) is None`)).value).toBe("True");
			await expect(worker.request("make_function", { target: `0x${inside}` })).rejects.toThrow(
				/inside _start.*force/,
			);
			expect(await view(worker, "asm", "_start")).toBe(entryAsm);
			expect((await exec(worker, `make_function('omp_global')`)).error).toContain("data or non-executable");
			expect((await exec(worker, `bv.get_function_at(${data}) is None`)).value).toBe("True");
			expect(await worker.request("make_function", { target: `0x${inside}`, force: true })).toEqual({
				ea: `0x${inside}`,
				name: `sub_${inside}`,
			});

			// exec: output, value and error; a raising call reverts its own edits and nothing earlier.
			expect(await exec(worker, "print('out')\n1 + 2")).toEqual({ output: "out\n", value: "3", error: null });
			const failed = await exec(
				worker,
				[
					`rename('${untouched[1]}', 'omp_reverted')`,
					"comment('omp_kept', 'reverted note')",
					"print('ran')",
					"raise RuntimeError('boom')",
				].join("\n"),
			);
			expect(failed.output).toBe("ran\n");
			expect(failed.value).toBeNull();
			expect(failed.error).toContain("RuntimeError: boom");
			expect((await exec(worker, "[name for _, name in functions('^omp_')], func('omp_kept').comment")).value).toBe(
				"(['omp_kept'], 'omp note')",
			);

			// An interrupt ends the running exec with the interrupt error, reverts it, and the worker carries on.
			const interrupted = await exec(worker, `rename('${untouched[1]}', 'omp_interrupted')\nwhile True: pass`, {
				timeoutMs: 500,
			});
			expect(interrupted.error).toBe("KeyboardInterrupt: interrupted (timeout or cancel)");
			expect(await ompFunctions(worker)).toBe("['omp_kept']");

			await worker.request("save", {});
			expect(worker.needsSave).toBe(false);
			await finish(worker);

			// The published file is an ordinary database: moved elsewhere, it opens in place.
			const database = tmp.join("mine.bndb");
			fs.renameSync(path.join(dir, "true.bndb"), database);
			worker = await open(inPlaceLocation(database));
			expect(worker.idbPath).toBe(database);
			expect(worker.info).toMatchObject({ module: "true", format: "ELF" });
			expect(worker.needsSave).toBe(false);
			// No input file sits beside an in-place database: it reports the digests of the file it was created from.
			expect(await view(worker, "overview")).toContain(`sha256 ${sha256}\n`);
			expect((await view(worker, "pseudocode", "omp_kept")).split("\n").slice(0, 2)).toEqual([
				expect.stringMatching(new RegExp(`^// omp_kept @ 0x${edited[0]}-0x[0-9a-f]+$`)),
				"int32_t omp_kept(int32_t a, char* b)",
			]);
			const persisted = await exec(
				worker,
				[
					"func('omp_kept').comment",
					`str(bv.get_data_var_at(0x${dataStart}).type)`,
					"hex(resolve('omp_global'))",
					`func(0x${inside}).start == 0x${inside}`,
				].join(", "),
			);
			expect(persisted.value).toBe(`('omp note', 'uint32_t', '0x${dataStart}', True)`);
			// A name Binary Ninja generated has no symbol and no cached IL after a reopen; it still opens both ways.
			const cold = await view(worker, "pseudocode", untouched[1]);
			expect(cold).toStartWith(`// ${untouched[1]} @ 0x${untouched[0]}-0x`);
			expect(cold).not.toContain("showing disassembly");
			expect(await view(worker, "asm", untouched[1])).toStartWith(`0x${untouched[0]}  `);
			// Patched bytes do not change them: they stay the analyzed file's.
			expect((await exec(worker, "bv.write(bv.start + 0x40, b'\\x90')")).error).toBeNull();
			expect(await view(worker, "overview")).toContain(`sha256 ${sha256}\n`);
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"retains edits across reconnect, discards on close, and saves on SIGTERM",
		async () => {
			const staged = await store();
			const { dir } = staged;
			let { worker } = staged;
			const [first, second] = unnamedFunctions(await view(worker, "overview"));
			if (!first || !second) throw new Error(`${INPUT} has no unnamed functions to edit`);
			await worker.request("rename", { target: first[1], name: "omp_saved" });
			await worker.request("save", {});
			await worker.request("rename", { target: second[1], name: "omp_unsaved" });

			// A connection without the token is closed unanswered.
			const { endpoint, token } = worker.state();
			const connect = async (password: string, probe = false) => {
				const connection = await IpcConnection.connect(endpoint, { framing: "lines", timeoutMs: 5_000 });
				const lines: string[] = [];
				const closed = Promise.withResolvers<void>();
				connection.start(
					line => lines.push(line),
					() => closed.resolve(),
				);
				connection.send(JSON.stringify({ token: password }));
				if (probe) connection.send(JSON.stringify({ id: 1, method: "status", params: {} }));
				await closed.promise;
				return lines;
			};
			expect(await connect(`${token}-wrong`, true)).toEqual([]);
			// An authenticated replacement disconnects when the supervisor reconnects.
			await connect(token);
			expect(await worker.request("status", {})).toMatchObject({ open: true, idb: path.join(dir, "true.bndb") });
			expect(await ompFunctions(worker)).toBe("['omp_saved', 'omp_unsaved']");

			await finish(worker);

			worker = await staged.reopen();
			// A managed database reports the digests of its staged input.
			expect(await view(worker, "overview")).toContain(`sha256 ${await digest()}\n`);
			expect(await ompFunctions(worker)).toBe("['omp_saved']");
			await worker.request("rename", { target: second[1], name: "omp_sigterm" });
			expect(worker.needsSave).toBe(true);
			process.kill(worker.pid, "SIGTERM");
			expect(await worker.exited).toBe(0);

			worker = await staged.reopen();
			expect(await ompFunctions(worker)).toBe("['omp_saved', 'omp_sigterm']");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cxx)(
		"refuses ambiguous edits and collisions, but accepts exact addresses and demangled searches",
		async () => {
			if (!cxx) throw new Error("no C++ compiler");
			const src = tmp.join("src");
			await Bun.write(
				path.join(src, "a.cpp"),
				`static int scale(int n) { return n * 2; }
namespace shop {
int pack(int count) { return count + 4; }
double pack(double weight) { return weight + 1.5; }
}
int second(int);
int main() { return scale(1) + second(2); }`,
			);
			await Bun.write(
				path.join(src, "b.cpp"),
				`static int scale(int n) { return n * 3; }
int second(int n) { return scale(n); }`,
			);
			await $`${cxx} -O0 -o labels a.cpp b.cpp`.cwd(src).quiet();
			const { worker } = await store(path.join(src, "labels"));
			expect((await exec(worker, `len(functions('^shop::pack$'))`)).value).toBe("2");
			await expect(view(worker, "xrefs", "shop::pack")).rejects.toThrow(/ambiguous.*0x[\da-f]+, 0x/);
			const ambiguous = { target: "scale", text: "which one?" };
			await expect(worker.request("comment", ambiguous)).rejects.toThrow(/ambiguous.*0x[\da-f]+, 0x/);
			await expect(worker.request("rename", { target: "main", name: "second" })).rejects.toThrow(/already exists/);
			const addresses = await exec(
				worker,
				`a, b = [ea for ea, name in functions('scale')]
comment(b, 'second only')
func(a).comment, func(b).comment, func('main').name`,
			);
			expect(addresses.value).toBe("('', 'second only', 'main')");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cc)(
		"keeps a static definition distinct from a same-named import when editing by name",
		async () => {
			const { worker } = await store(await buildLibrary());
			const targets = await exec(
				worker,
				`targets = [ea for ea, name in functions('^dep_fn$')]
print(', '.join(hex(ea) for ea in targets))
sorted(callers(ea) for ea in targets)`,
			);
			expect(targets.value).toBe("[['api'], ['local_use']]");
			await expect(worker.request("comment", { target: "dep_fn", text: "ambiguous" })).rejects.toThrow(
				targets.output.trim(),
			);
			expect((await exec(worker, "[func(ea).comment for ea in targets]")).value).toBe("['', '']");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cc)(
		"protects the interior of typed data even in executable code and allows unclaimed code there",
		async () => {
			const { worker } = await store(await buildLibrary());
			const setup = await exec(
				worker,
				`f = func('local_use')
start = f.start
bv.remove_user_function(f)
wait_analysis()
set_type(start, 'uint32_t')
inside = start + 1
assert bv.is_offset_executable(inside) and bv.is_offset_code_semantics(inside)
assert not bv.get_functions_containing(inside) and bv.get_string_at(inside) is None
assert bv.get_data_var_at(inside).address == start
print(hex(inside))`,
			);
			expect(setup.error).toBeNull();
			await expect(worker.request("make_function", { target: setup.output.trim() })).rejects.toThrow(/data.*force/);
			const restored = await exec(
				worker,
				`assert bv.get_function_at(inside) is None
bv.undefine_user_data_var(start)
wait_analysis()
assert bv.get_function_at(start) is None
make_function(start)['ea'] == hex(start) and bv.get_function_at(start).start == start`,
			);
			expect(restored.error).toBeNull();
			expect(restored.value).toBe("True");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cc || process.arch !== "x64")(
		"creates functions on code that merely resembles data, and still refuses tables and text in code",
		async () => {
			if (!cc) throw new Error("no C compiler on PATH");
			const src = tmp.join("src");
			await Bun.write(
				path.join(src, "mixed.c"),
				`int main(void) { return 0; }
__asm__(".text\\n.type saves, @function\\nsaves:\\n"
	"push %r15\\n push %r14\\n push %r13\\n push %r12\\n push %rbp\\n push %rbx\\n sub $24, %rsp\\n"
	"add $24, %rsp\\n pop %rbx\\n pop %rbp\\n pop %r12\\n pop %r13\\n pop %r14\\n pop %r15\\n ret\\n"
	".size saves, .-saves\\n"
	".balign 16\\n.type table, @object\\ntable: .long 0x11223344, 0x55667788\\n.size table, .-table\\n"
	"note: .asciz \\"text in code\\"\\n");
`,
			);
			await $`${cc} -O0 -o mixed mixed.c`.cwd(src).quiet();
			const { worker } = await store(path.join(src, "mixed"));
			// The six pushes are the printable bytes `AWAVAUATUSH`, and an address taken elsewhere leaves a
			// `void` variable. Neither makes it data.
			const setup = await exec(
				worker,
				`f = func('saves')
start = f.start
bv.remove_user_function(f)
wait_analysis()
bv.define_data_var(start, binaryninja.Type.void())
assert bv.get_function_at(start) is None and bv.get_string_at(start).value == 'AWAVAUATUSH'
print(hex(start), hex(resolve('table')), hex(resolve('note') + 5))`,
			);
			expect(setup.error).toBeNull();
			const [code, table, text] = setup.output.trim().split(" ");
			for (const target of [table, text]) {
				await expect(worker.request("make_function", { target })).rejects.toThrow(/data.*force/);
			}
			expect(await worker.request("make_function", { target: code })).toEqual({ ea: code, name: "saves" });
			// Naming code before creating it does not turn it into data.
			const named = await exec(
				worker,
				`bv.remove_user_function(bv.get_function_at(start))
wait_analysis()
for symbol in bv.get_symbols(start, 1):
    bv.undefine_auto_symbol(symbol)
rename(start, 'omp_handler')
make_function('omp_handler')['ea'] == hex(start) and bv.get_function_at(start) is not None`,
			);
			expect(named).toMatchObject({ error: null, value: "True" });
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cc)(
		"types an object file's external function so its callers use the prototype",
		async () => {
			if (!cc) throw new Error("no C compiler on PATH");
			const src = tmp.join("src");
			await Bun.write(path.join(src, "unit.c"), "int remote(int);\nint caller(int n) { return remote(n) + 1; }\n");
			await $`${cc} -O1 -c unit.c`.cwd(src).quiet();
			const { worker } = await store(path.join(src, "unit.o"));
			await worker.request("set_type", { target: "remote", decl: "int remote(int first, char *second, int third)" });
			expect(await view(worker, "pseudocode", "caller")).toMatch(/remote\([^,()]+, [^,()]+, [^,()]+\)/);
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cc)(
		"resolves the globals of a position-independent debug build to their mapped addresses",
		async () => {
			if (!cc) throw new Error("no C compiler on PATH");
			const src = tmp.join("src");
			await Bun.write(
				path.join(src, "debug.c"),
				"int tally = 7;\nint bump(int n) { return tally += n; }\nint main(void) { return bump(1); }\n",
			);
			await $`${cc} -g -O0 -fPIE -pie -o debug debug.c`.cwd(src).quiet();
			const { worker } = await store(path.join(src, "debug"));
			// The DWARF importer also names the address `tally` had before relocation.
			expect(await view(worker, "xrefs", "tally")).toMatch(/ in bump$/m);
			expect((await exec(worker, "bv.read(resolve('tally'), 1)")).value).toBe("b'\\x07'");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!armCc)(
		"treats an ARM import and the Thumb veneer in front of its PLT entry as one name",
		async () => {
			if (!armCc) throw new Error("no ARM compiler on PATH");
			const src = tmp.join("src");
			await Bun.write(
				path.join(src, "thumb.c"),
				`#include <stdlib.h>
void *grab(int n) { void *p = malloc(n); if (!p) abort(); return p; }
void drop(void *p) { free(p); }
int main(void) { drop(grab(4)); free(grab(8)); return 0; }
`,
			);
			await $`${armCc} -O2 -mthumb -fno-inline -o thumb thumb.c`.cwd(src).quiet();
			const { worker } = await store(path.join(src, "thumb"));
			// `drop` tail-calls `free`, which only the veneer allows from Thumb; `main` calls the entry itself.
			const refs = await view(worker, "xrefs", "free");
			expect(refs).toMatch(/ in drop$/m);
			expect(refs).toMatch(/ in main$/m);
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!cc)(
		"resolves imports and distinguishes calls through the PLT and import slot",
		async () => {
			const library = await buildLibrary();
			const { worker } = await store(library);

			const imports = await view(worker, "imports");
			const names = imports.split("\n").map(line => line.replace(/^0x[0-9a-f]+ {2}/, ""));
			expect(names).toContain("puts");
			const bare = await exec(worker, `imports('^puts$')`);
			expect(bare.value).toContain("'puts'");
			expect((await exec(worker, `imports('^!puts$')`)).value).toBe(bare.value);
			// Binary Ninja also keeps the import as `dep_fn@DEP_1`.
			expect(names.filter(name => name.startsWith("dep_fn"))).toEqual(["dep_fn"]);
			// The PLT entry of the library's own `helper` is typed as an import.
			expect(names).not.toContain("helper");
			expect(await view(worker, "pseudocode", "helper")).toMatch(/\+ (41|0x29)\b/);

			// By name, `puts` is its PLT entry: `api` calls that, `direct` calls through the import
			// slot and `tail` jumps through it. The entry's own jump through the slot is no caller.
			expect((await exec(worker, "callers('puts')")).value).toBe("['api', 'direct', 'tail']");
			const byName = await view(worker, "xrefs", "puts");
			expect(byName).toMatch(/^0x[0-9a-f]+ {2}CALL {2}in api$/m);
			expect(byName).toMatch(/^0x[0-9a-f]+ {2}CALL {2}in direct$/m);
			expect(byName).toMatch(/^0x[0-9a-f]+ {2}CODE {2}in tail$/m);
			expect(byName).not.toMatch(/in puts$/m);
			// Binary Ninja names `tail` `puts` as well; it is not the entry, and nothing calls it.
			expect((await exec(worker, "callers('tail')")).value).toBe("[]");
			// The library's own `helper` is only reached through its PLT entry.
			expect((await exec(worker, "callers('helper')")).value).toBe("['api']");

			// Asked by address, the slot shows the plumbing as it is. Binary Ninja reports the
			// entry's jump as a call instruction; it is a jump.
			const slot = /^(0x[0-9a-f]+) {2}puts$/m.exec(imports)?.[1];
			if (!slot) throw new Error(`no import slot for puts in:\n${imports}`);
			const bySlot = await view(worker, "xrefs", slot);
			expect(bySlot).toMatch(/^0x[0-9a-f]+ {2}CODE {2}in puts$/m);
			expect(bySlot).toMatch(/^0x[0-9a-f]+ {2}CALL {2}in direct$/m);

			// From the other end: `api` makes three calls, and `tail` only jumps.
			const codeRefs = (target: string) =>
				`[(x['type'], name_of(x['to'])) for x in xrefs_from('${target}') if x['type'] != 'DATA']`;
			expect((await exec(worker, codeRefs("api"))).value).toBe(
				"[('CALL', 'puts'), ('CALL', 'dep_fn'), ('CALL', 'helper')]",
			);
			expect((await exec(worker, codeRefs("tail"))).value).toBe("[('CODE', 'puts')]");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"shows a function Binary Ninja skipped as disassembly and names the reason",
		async () => {
			const { worker } = await store();
			const skip = [
				"from binaryninja.enums import FunctionAnalysisSkipOverride",
				"func('_start').analysis_skip_override = FunctionAnalysisSkipOverride.AlwaysSkipFunctionAnalysis",
				"wait_analysis()",
			].join("\n");
			expect((await exec(worker, skip)).error).toBeNull();

			const [header, reason, ...body] = (await view(worker, "pseudocode", "_start")).split("\n");
			expect(header).toStartWith("// _start @ 0x");
			expect(reason).toContain("AlwaysSkipReason");
			expect(body.join("\n")).toBe(await view(worker, "asm", "_start"));
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"honors interrupts before an undo span, but not during commit",
		async () => {
			const { worker } = await store();
			const [first, second] = unnamedFunctions(await view(worker, "overview"));
			if (!first || !second) throw new Error(`${INPUT} has no unnamed functions to edit`);
			const undoEntries = async () => Number((await exec(worker, "len(bv.file.undo_entries)")).value);

			// The interrupt lands exactly when the worker commits: too late to stop the request.
			const atCommit = `import signal
commit = bv.commit_undo_actions
def interrupted_commit(span):
    bv.commit_undo_actions = commit
    signal.raise_signal(signal.SIGINT)
    return commit(span)
bv.commit_undo_actions = interrupted_commit
rename('${first[1]}', 'omp_committed')`;
			expect((await exec(worker, atCommit)).error).toBeNull();
			expect(await ompFunctions(worker)).toBe("['omp_committed']");
			expect(await undoEntries()).toBe(1);

			const atBegin = `import signal
begin = bv.begin_undo_actions
def interrupted_begin():
    bv.begin_undo_actions = begin
    span = begin()
    signal.raise_signal(signal.SIGINT)
    return span
bv.begin_undo_actions = interrupted_begin`;
			expect((await exec(worker, atBegin)).error).toBeNull();
			await expect(worker.request("rename", { target: second[1], name: "omp_never" })).rejects.toThrow(
				/interrupted/,
			);
			expect(await ompFunctions(worker)).toBe("['omp_committed']");
			// An edit made under a span left open would never become an undo entry.
			await worker.request("rename", { target: second[1], name: "omp_after" });
			expect(await ompFunctions(worker)).toBe("['omp_committed', 'omp_after']");
			expect(await undoEntries()).toBe(2);
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"writes nothing on a saving close of an unchanged database, and saves exec edits the dirty flags miss",
		async () => {
			const staged = await store();
			const database = path.join(staged.dir, "true.bndb");
			let { worker } = staged;
			await finish(worker, true);
			const created = await digest(database);

			// Views read; a saving close after them leaves the file byte for byte as it was.
			worker = await staged.reopen();
			expect(await view(worker, "pseudocode", "_start")).toStartWith("// _start @ 0x");
			expect(worker.needsSave).toBe(false);
			await finish(worker, true);
			expect(await digest(database)).toBe(created);

			// Metadata raises neither dirty flag, yet it came from an exec: the saving close keeps it.
			worker = await staged.reopen();
			expect((await exec(worker, "bv.store_metadata('omp.note', 'kept')")).error).toBeNull();
			await finish(worker, true);
			expect(await digest(database)).not.toBe(created);
			worker = await staged.reopen();
			expect((await exec(worker, "bv.query_metadata('omp.note')")).value).toBe("'kept'");
			await finish(worker);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(isRoot)(
		"answers a creation it cannot write with an error and publishes no database",
		async () => {
			const dir = stageInput();
			const loc = storeLocation(dir, true);
			const worker = await spawn(loc);
			fs.chmodSync(dir, 0o555);

			await expect(worker.open(loc)).rejects.toThrow(/cannot create database .*true\.bndb/);
			expect(worker.opened).toBe(false);
			expect(fs.readdirSync(dir).filter(name => name !== "db.lock")).toEqual(["true"]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"refuses a file that only carries the .bndb extension and leaves it untouched",
		async () => {
			const impostor = tmp.join("plain.bndb");
			fs.copyFileSync(INPUT, impostor);
			const loc = inPlaceLocation(impostor);
			const worker = await spawn(loc);

			await expect(worker.open(loc)).rejects.toThrow(/plain\.bndb is not a Binary Ninja database/);
			expect(worker.opened).toBe(false);
			expect(await digest(impostor)).toBe(await digest());
		},
		TEST_TIMEOUT_MS,
	);
});
