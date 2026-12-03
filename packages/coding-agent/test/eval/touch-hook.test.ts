import { describe, expect, it } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { touchHookEnv } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/env";
import { touchHookDir } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/stage";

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
		Buffer.from(`\x01\x01\x01h${root}${path.sep}`),
		typeof name === "string" ? Buffer.from(name) : name,
	]);
}

async function runHook(
	runtime: string,
	flag: string,
	code: string,
	options?: { interruptFirst?: boolean; crossDirectory?: boolean; sync?: boolean },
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
				frames.push({ body: pending.subarray(4, end), connection, before: fs.readFileSync(target, "utf8") });
				pending = pending.subarray(end);
				if (options?.interruptFirst && frames.length === 1) process.kill(pid, "SIGINT"); // Withhold this ACK.
				else conn.write(Buffer.from([frames.length === 1 ? 0 : 1]));
			}
		});
	});
	try {
		fs.writeFileSync(target, "before");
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

describe.skipIf(process.platform === "win32")("Unix touch hooks", () => {
	for (const [runtime, flag, code] of [
		["node", "-e", js],
		["bun", "-e", js],
		["python3", "-c", py],
		["python2.7", "-c", py],
	] as const) {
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
