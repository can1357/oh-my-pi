import { describe, expect, it, vi } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { touchHookEnv } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/env";
import { touchHookDir } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/stage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// Probe a missing byte name: even Unix filesystems that forbid non-UTF-8 names can run this.
const js = `const fs = require("node:fs");
try { fs.unlinkSync(Buffer.from([0xff])); } catch {}
for (const dir of ["node_modules", ".jj", "site-packages"]) fs.writeFileSync(dir + "/bulk", "ignored");
const fd = fs.openSync(Buffer.from("link/../é.txt"), "w");
fs.writeSync(fd, "after");
fs.closeSync(fd);
const appended = fs.openSync("link/../é.txt", "a");
fs.writeSync(appended, "!");
fs.closeSync(appended);`;
const py = String.raw`import os
try: os.unlink(b"\xff")
except OSError: pass
for directory in ("node_modules", ".jj", "site-packages"):
    with open(directory + "/bulk", "wb") as f: f.write(b"ignored")
with open(b"link/../\xc3\xa9.txt", "wb") as f: f.write(b"after")
with open(u"link/../\u00e9.txt", "ab") as f: f.write(b"!")`;

const targetName = "é.txt";

function touchFrame(root: string, name: string | Buffer) {
	return Buffer.concat([
		Buffer.from(`\x01\x0a\x01h${root}${path.sep}`),
		typeof name === "string" ? Buffer.from(name) : name,
	]);
}

async function runHook(
	runtime: string,
	flag: string,
	code: string,
	options?: {
		interruptFirst?: boolean;
		crossDirectory?: boolean;
		sync?: boolean;
		setup?: (root: string) => void;
		ack?: (root: string, body: Buffer) => number;
	},
) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "th-")));
	const target = path.join(root, targetName);
	const cwd = options?.crossDirectory ? path.join(root, "start") : root;
	const sock = process.platform === "win32" ? `\\\\.\\pipe\\omp-touch-${crypto.randomUUID()}` : path.join(root, "s");
	const frames: { body: Buffer; connection: number; before: string }[] = [];
	let connections = 0;
	let pid: number;
	const server = net.createServer(conn => {
		const connection = ++connections;
		let pending: Buffer = Buffer.alloc(0);
		conn.on("data", chunk => {
			if (typeof chunk === "string") throw new Error("Expected a binary touch frame");
			pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
			while (pending.length >= 4) {
				const end = 4 + pending.readUInt32LE();
				if (pending.length < end) return;
				const body = pending.subarray(4, end);
				frames.push({ body, connection, before: fs.readFileSync(target, "utf8") });
				pending = pending.subarray(end);
				if (options?.interruptFirst && frames.length === 1) process.kill(pid, "SIGINT"); // Withhold this ACK.
				else conn.write(Buffer.from([options?.ack?.(root, body) ?? (frames.length === 1 ? 0 : 1)]));
			}
		});
	});
	try {
		fs.writeFileSync(target, "before");
		if (options?.setup) options.setup(root);
		else fs.mkdirSync(path.join(root, ".git"));
		if (options?.crossDirectory) {
			for (const name of ["node_modules", ".jj", "site-packages"])
				fs.mkdirSync(path.join(cwd, name), { recursive: true });
			const nested = path.join(root, "nested");
			fs.mkdirSync(nested);
			// `link/../é.txt` changes the file in root, not one under the process's cwd.
			fs.symlinkSync(nested, path.join(cwd, "link"));
		}
		const listening = once(server, "listening");
		server.listen(sock);
		await listening;
		const child = Bun.spawn([runtime, flag, code], {
			cwd,
			env: {
				...process.env,
				...touchHookEnv(await touchHookDir(), process.env),
				PI_TOUCH_SYNC: options?.sync ? "1" : "0",
				PI_TOUCH_SOCK: sock,
				PI_TOUCH_ID: "h",
				PYTHONDONTWRITEBYTECODE: "1",
			},
		});
		pid = child.pid;
		expect(await child.exited).toBe(0);
		return { cwd, frames, after: fs.readFileSync(target, "utf8") };
	} finally {
		if (server.listening) {
			const closed = once(server, "close");
			server.close();
			await closed;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
}

for (const runtime of ["node", "bun"]) {
	it.skipIf(!Bun.which(runtime))(
		`${runtime}: replaces an inherited omp preload without dropping a user's preload`,
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "th-upgrade-"));
			try {
				const user = path.join(root, "_omp_preload.cjs");
				fs.writeFileSync(user, "process.env.USER_PRELOAD_RAN = 'yes';");
				const stale = path.join(root, "cache", "touch-hook", "oldhash", "_omp_preload.cjs");
				const env = {
					...process.env,
					NODE_OPTIONS: `--require ${JSON.stringify(user)} --require ${JSON.stringify(stale)}`,
					BUN_OPTIONS: `--preload=${user} --preload=${stale}`,
				};
				const child = Bun.spawn([runtime, "-e", "process.exit(process.env.USER_PRELOAD_RAN === 'yes' ? 0 : 1)"], {
					env: { ...env, ...touchHookEnv(await touchHookDir(), env) },
				});
				expect(await child.exited).toBe(0);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

it("takes an outer omp's hook out of an environment and leaves the user's values", async () => {
	const own = { PYTHONPATH: path.resolve("mine"), NODE_OPTIONS: "--no-warnings", BUN_OPTIONS: "--smol" };
	const hooked = { ...own, ...touchHookEnv(await touchHookDir(), own) };
	expect({ ...hooked, ...touchHookEnv(undefined, hooked) }).toEqual(own);
});

describe.skipIf(process.platform === "win32")("Unix touch hooks", () => {
	for (const [runtime, flag, code] of [
		["node", "-e", js],
		["bun", "-e", js],
		["python3", "-c", py],
		["python2.7", "-c", py],
	] as const) {
		it.skipIf(!Bun.which(runtime))(
			`${runtime}: gates files by physical directory across nested checkouts`,
			async () => {
				const repo = "loose/checkout";
				const blocked = `${repo}/blocked`;
				const nested = `${blocked}/child/nested`;
				const flip = `${repo}/flip`;
				const flipBack = `${repo}/flip-back`;
				const attempts = JSON.stringify([
					...Array.from({ length: 64 }, (_, n) => `loose/plain/${n}.txt`),
					"loose/missing/deep/file",
					`${repo}/new`,
					`${repo}/missing/deep/file`,
					`${blocked}/first`,
					`${blocked}/second`,
					`${blocked}/child/third`,
					`${nested}/new`,
					`${repo}/file-only.log`,
					`${repo}/ordinary`,
					`${repo}/retry`,
					`${repo}/retry`,
					"alias/file",
					flip,
					"alias/file",
					flipBack,
					"alias/file",
					"link/../through-link",
					`${repo}/.gitignore`,
					`${repo}/.gitignore`,
					`${blocked}/later`,
					`${repo}/file-only.log`,
				]);
				const script = runtime.startsWith("python")
					? `import os
for name in ${attempts}:
    try:
        with open(name, "wb") as f: f.write(b"x")
    except IOError: pass
os.rename("loose/standalone", "loose/moved")
with open("loose/plain/outside", "wb") as f: f.write(b"x")
os.mkdir("loose/plain/.git")
with open("loose/plain/inside", "wb") as f: f.write(b"x")`
					: `const fs = require("node:fs");
for (const name of ${attempts}) {
    try {
        const fd = fs.openSync(name, "w");
        fs.writeSync(fd, "x");
        fs.closeSync(fd);
    } catch (e) { if (e.code !== "ENOENT") throw e; }
}
fs.renameSync("loose/standalone", "loose/moved");
fs.closeSync(fs.openSync("loose/plain/outside", "w"));
fs.mkdirSync("loose/plain/.git");
fs.closeSync(fs.openSync("loose/plain/inside", "w"));`;
				let refused = false;
				const { cwd, frames } = await runHook(runtime, flag, script, {
					setup(root) {
						for (const dir of [
							"loose/plain",
							"loose/standalone/.git",
							repo,
							nested,
							"second/.git",
							".metadata/objects",
							".metadata/refs",
						])
							fs.mkdirSync(path.join(root, dir), { recursive: true });
						fs.writeFileSync(path.join(root, ".metadata", "HEAD"), "ref: refs/heads/main\n");
						fs.writeFileSync(path.join(root, repo, ".git"), "gitdir: ../../.metadata\n");
						fs.writeFileSync(path.join(root, repo, ".gitignore"), "blocked/\n*.log\n");
						fs.mkdirSync(path.join(root, nested, ".git"));
						fs.symlinkSync(repo, path.join(root, "alias"));
						fs.symlinkSync(blocked, path.join(root, "link"));
					},
					ack(root, body) {
						const file = path.relative(root, body.subarray(4).toString());
						if (file === `${blocked}/first`) return 3;
						if (file === flip || file === flipBack) {
							const alias = path.join(root, "alias");
							fs.unlinkSync(alias);
							fs.symlinkSync(file === flip ? blocked : "second", alias);
						}
						if (file === `${repo}/retry` && !refused) {
							refused = true;
							return 0;
						}
						return 1; // File-only ignores, unlike ignored directories, get an ordinary ACK.
					},
				});
				expect(frames.map(frame => frame.body)).toEqual(
					[
						`${repo}/new`,
						`${repo}/missing/deep/file`,
						`${blocked}/first`,
						`${nested}/new`,
						`${repo}/file-only.log`,
						`${repo}/ordinary`,
						`${repo}/retry`,
						`${repo}/retry`,
						"alias/file",
						flip,
						flipBack,
						"alias/file",
						"link/../through-link",
						`${repo}/.gitignore`,
						`${repo}/.gitignore`,
						`${blocked}/later`,
						`${repo}/file-only.log`,
						"loose/standalone",
						"loose/plain/inside",
					].map(name => touchFrame(cwd, name)),
				);
			},
		);

		for (const sync of [false, true]) {
			it.skipIf(!Bun.which(runtime))(
				`${runtime}: reports cross-directory writes before mutation (${sync ? "sync" : "dedup"})`,
				async () => {
					const { cwd, frames, after } = await runHook(runtime, flag, code, { crossDirectory: true, sync });
					const body = touchFrame(cwd, `link/../${targetName}`);
					expect(frames).toEqual([
						{ body: touchFrame(cwd, Buffer.from([0xff])), connection: 1, before: "before" },
						{ body, connection: 1, before: "before" },
						...(sync ? [{ body, connection: 1, before: "after" }] : []),
					]);
					expect(after).toBe("after!");
				},
			);
		}
	}

	for (const runtime of ["python3", "python2.7"]) {
		it.skipIf(!Bun.which(runtime))(
			`${runtime}: keeps the agent's PYTHONUNBUFFERED from the processes a program starts`,
			async () => {
				const hook = touchHookEnv(await touchHookDir(), process.env);
				const code = String.raw`import subprocess, sys
probe = "import os; print(os.environ.get('PYTHONUNBUFFERED'))"
sys.stdout.write(subprocess.check_output([sys.executable, "-c", probe]).decode())`;
				const child = async (value: string) => {
					const proc = Bun.spawn([runtime, "-c", code], {
						env: { ...process.env, ...hook, PYTHONUNBUFFERED: value, PYTHONDONTWRITEBYTECODE: "1" },
						stdout: "pipe",
					});
					return (await new Response(proc.stdout).text()).trim();
				};
				expect(await child("2")).toBe("None");
				expect(await child("1")).toBe("1");
			},
		);

		it.skipIf(!Bun.which(runtime))(`${runtime}: hides the hook module and still reports writes`, async () => {
			const code = String.raw`import gc, sys
assert "_omp_pyhook" not in sys.modules, sys.modules["_omp_pyhook"]
gc.collect()
with open(u"\u00e9.txt", "wb") as f: f.write(b"after")`;
			const { cwd, frames, after } = await runHook(runtime, "-c", code);
			expect(frames).toEqual([{ body: touchFrame(cwd, targetName), connection: 1, before: "before" }]);
			expect(after).toBe("after");
		});

		it.skipIf(!Bun.which(runtime))(`${runtime}: retries an interrupted write on a fresh connection`, async () => {
			const code = String.raw`p = u"\u00e9.txt"
try:
    with open(p, "wb") as f: f.write(b"interrupted")
except KeyboardInterrupt:
    pass
else:
    raise AssertionError("SIGINT did not abort the open")
with open(p, "wb") as f: f.write(b"retried")
with open(p, "ab") as f: f.write(b"!")`;
			const { cwd, frames, after } = await runHook(runtime, "-c", code, { interruptFirst: true });
			const body = touchFrame(cwd, targetName);
			expect(frames).toEqual([
				{ body, connection: 1, before: "before" },
				{ body, connection: 2, before: "before" },
			]);
			expect(after).toBe("retried!");
		});
	}
});

const windowsPython = Bun.which("python") ?? "python3";
it.skipIf(process.platform !== "win32" || !Bun.which(windowsPython))(
	"Python: resolves a Windows drive-less rooted path",
	async () => {
		const code = String.raw`import os
drive, rooted = os.path.splitdrive(os.path.abspath(u"\u00e9.txt"))
with open(rooted, "wb") as f: f.write(b"written")`;
		const { cwd, frames, after } = await runHook(windowsPython, "-c", code);
		expect(frames).toEqual([{ body: touchFrame(cwd, targetName), connection: 1, before: "before" }]);
		expect(after).toBe("written");
	},
);

// The host would open a reported pipe to inspect it, taking a single-instance pipe from its client (#24762).
describe.skipIf(process.platform !== "win32")("Windows touch hooks", () => {
	const jsPipe = String.raw`const fs = require("node:fs");
for (const pipe of ["\\\\.\\pipe\\omp-absent", "//./pipe/omp-absent"]) try { fs.openSync(pipe, "w"); } catch {}
fs.writeFileSync("é.txt", "written");`;
	const pyPipe = String.raw`for pipe in (r"\\.\pipe\omp-absent", "//./pipe/omp-absent"):
    try: open(pipe, "wb")
    except OSError: pass
with open(u"\u00e9.txt", "wb") as f: f.write(b"written")`;
	for (const [runtime, flag, code] of [
		["node", "-e", jsPipe],
		["bun", "-e", jsPipe],
		[windowsPython, "-c", pyPipe],
	] as const) {
		it.skipIf(!Bun.which(runtime))(`${runtime}: reports a file but not a named pipe`, async () => {
			const { cwd, frames, after } = await runHook(runtime, flag, code);
			expect(frames).toEqual([{ body: touchFrame(cwd, targetName), connection: 1, before: "before" }]);
			expect(after).toBe("written");
		});
	}
});

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"writes the touch hook preload into the XDG cache",
	async () => {
		using temp = TempDir.createSync("omp-touch-hook-xdg-");
		const xdg = temp.join("xdg-cache");
		await fs.promises.mkdir(path.join(xdg, "omp"), { recursive: true });
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import * as os from "node:os";
import * as path from "node:path";
import { touchHookDir } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/stage";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
const config = path.join(process.env.OMP_HOOK_TEST_ROOT, "config");
process.env.PI_CONFIG_DIR = path.relative(os.homedir(), config);
setAgentDir(path.join(config, "agent"));
console.log(await touchHookDir());`,
			],
			{
				cwd: import.meta.dir,
				env: { ...process.env, BUN_OPTIONS: "", OMP_HOOK_TEST_ROOT: temp.path(), XDG_CACHE_HOME: xdg },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		// stderr rides along so a failed import or resolver throw shows its cause.
		expect({ code, stderr }).toMatchObject({ code: 0 });
		const dir = stdout.trim();
		expect(path.dirname(dir)).toBe(path.join(xdg, "omp", "cache", "touch-hook"));
		expect(await Bun.file(path.join(dir, "_omp_preload.cjs")).exists()).toBe(true);
	},
);

// Windows refuses to rename over a file another process holds open (#21819).
it("keeps the hook file a concurrent call published when the rename over it is refused", async () => {
	const temp = TempDir.createSync("omp-touch-hook-stage-");
	const previousAgentDir = getAgentDir();
	setAgentDir(temp.path());
	const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (_staging, target) => {
		await Bun.write(String(target), "published by a concurrent call");
		throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
	});
	try {
		const dir = await touchHookDir();
		expect(rename).toHaveBeenCalled();
		expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
		expect(fs.readFileSync(path.join(dir, "sitecustomize.py"), "utf8")).toBe("published by a concurrent call");
	} finally {
		rename.mockRestore();
		setAgentDir(previousAgentDir);
		temp.removeSync();
	}
});
