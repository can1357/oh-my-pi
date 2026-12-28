import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as capability from "@oh-my-pi/pi-coding-agent/capability";
import type { SSHHost } from "@oh-my-pi/pi-coding-agent/capability/ssh";
import type { CapabilityResult } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { SshProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/ssh-protocol";
import { closeConnection, ensureConnection } from "@oh-my-pi/pi-coding-agent/ssh/connection-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { ptree, readLines, TempDir } from "@oh-my-pi/pi-utils";

// Live integration against `ssh localhost`. Skips automatically where key-based
// localhost SSH is unavailable (CI without sshd). Capability lookup is mocked
// empty so "localhost"/"-oProxy…" resolve through the opaque-destination branch,
// exercising the real connection-manager + file-transfer over a real ssh process.
const SSH_OK = (() => {
	try {
		const r = Bun.spawnSync(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "localhost", "true"]);
		return r.exitCode === 0;
	} catch {
		return false;
	}
})();

function mockEmptyHosts(): void {
	const result = { items: [], sources: [], diagnostics: [] } as unknown as CapabilityResult<SSHHost>;
	vi.spyOn(capability, "loadCapability").mockResolvedValue(result as CapabilityResult<unknown>);
}

const sh = async (script: string) => {
	await Bun.$`ssh -o BatchMode=yes localhost ${script}`.quiet();
};
/** Trimmed stdout of `script` on localhost; a failing command still answers. */
const remote = async (script: string) =>
	(await Bun.$`ssh -o BatchMode=yes localhost ${script}`.nothrow().text()).trim();

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(c => (c.type === "text" ? [c.text ?? ""] : [])).join("\n");
}

it.skipIf(!SSH_OK || process.platform === "win32")(
	"closing a shared SSH master lets an attached command finish",
	async () => {
		await using dir = await TempDir.create("mux-");
		const socket = dir.join("s");
		const host = { name: `omp-mux-${process.pid}`, host: `omp-mux-${process.pid}` };
		const exec = ptree.exec;
		// Use real localhost SSH, but keep discovery and all master operations
		// off the user's sockets and out of the localhost ownership cache
		using _route = vi.spyOn(ptree, "exec").mockImplementation((cmd, opts) => {
			if (cmd[0] !== "ssh" || !cmd.includes(host.host)) return exec(cmd, opts);
			const args = cmd.slice(1).map(arg => (arg === host.host ? "localhost" : arg));
			return exec(["ssh", "-S", args.includes("-G") ? "none" : socket, ...args], opts);
		});
		const mux = ["ssh", "-S", socket, "-o", "BatchMode=yes", "-o", "ProxyCommand=false"];
		try {
			await ensureConnection(host);
			// ProxyCommand=false prevents a direct connection if the socket is gone
			await using client = Bun.spawn([...mux, "localhost", "echo ready; cat"], {
				stdin: "pipe",
				stdout: "pipe",
				timeout: 5000,
			});
			const lines = readLines(client.stdout);
			const decoder = new TextDecoder();
			expect(decoder.decode((await lines.next()).value)).toBe("ready");
			await closeConnection(host.name);
			expect((await Bun.$`${mux} -O check localhost`.quiet().nothrow()).exitCode).not.toBe(0);
			client.stdin.write("after cleanup\n");
			await client.stdin.end();
			expect(decoder.decode((await lines.next()).value)).toBe("after cleanup");
			expect(await client.exited).toBe(0);
		} finally {
			await Bun.$`${mux} -O exit localhost`.quiet().nothrow();
		}
	},
);

describe.skipIf(!SSH_OK)("ssh:// handler against a real localhost ssh", () => {
	const handler = new SshProtocolHandler();
	const TMP = `/tmp/omp-ssh-e2e-${process.pid}`;
	const url = (file: string) => parseInternalUrl(`ssh://localhost${TMP}/${file}`);
	const read = async (file: string) => (await handler.resolve(url(file))).content;

	beforeAll(() => sh(`mkdir -p ${TMP}`));
	afterAll(() => remote(`rm -rf ${TMP}`));
	beforeEach(mockEmptyHosts);
	afterEach(() => vi.restoreAllMocks());

	it("reads a real remote text file byte-exact", async () => {
		await sh(`printf 'alpha\\n\\tbeta\\n' > ${TMP}/read.txt`);
		expect(await read("read.txt")).toBe("alpha\n\tbeta\n");
	});

	it("rejects an argument-injecting host before spawning ssh (no side effect runs)", async () => {
		await sh(`rm -f ${TMP}/PWNED`);
		// `-oProxyCommand=touch …` would execute locally if it reached ssh's argv.
		const injected = parseInternalUrl(
			`ssh://-oProxyCommand=touch%20${encodeURIComponent(`${TMP}/PWNED`)}/etc/hostname`,
		);
		await expect(handler.resolve(injected)).rejects.toThrow(/must not begin with/);
		expect(await remote(`test -e ${TMP}/PWNED && echo yes || echo no`)).toBe("no");
	});

	it("rejects a real binary file via full-buffer validation", async () => {
		// 9000 'a' bytes (valid past the old 8 KiB window) then one invalid UTF-8 byte.
		await sh(`sh -c 'head -c 9000 /dev/zero | tr "\\0" a > ${TMP}/bin; printf "\\377" >> ${TMP}/bin'`);
		await expect(handler.resolve(url("bin"))).rejects.toThrow(/binary or non-UTF-8/);
	});

	it("writes byte-exact, creating missing parents, leaves no temp, and the read path round-trips", async () => {
		await handler.write(url("write.txt"), "hi\n\t!\n");
		expect(await read("write.txt")).toBe("hi\n\t!\n");
		// The uniquely-named temp must have been renamed away (no leftovers).
		expect(await remote(`ls ${TMP} | grep -c omp-tmp || true`)).toBe("0");
		await handler.write(url("new/sub/notes.txt"), "nested\n");
		expect(await read("new/sub/notes.txt")).toBe("nested\n");
	});

	it("rejects a trailing-slash write target before staging (no directory created)", async () => {
		await expect(handler.write(url("newdir/"), "x\n")).rejects.toThrow(/directory path|trailing/);
		expect(await remote(`test -d ${TMP}/newdir && echo yes || echo no`)).toBe("no");
	});

	it("replaces a symlinked destination with a regular file (documented v1 limit)", async () => {
		await sh(`sh -c 'printf orig > ${TMP}/sym-target; ln -sf ${TMP}/sym-target ${TMP}/sym-link'`);
		await handler.write(url("sym-link"), "replaced\n");
		expect(await remote(`test -L ${TMP}/sym-link && echo link || echo regular`)).toBe("regular");
		expect(await read("sym-link")).toBe("replaced\n");
	});

	it("lists a real remote directory (dirs first, dotfiles included, no sourcePath)", async () => {
		await sh(`mkdir -p ${TMP}/listdir/sub && printf x > ${TMP}/listdir/a.txt && printf y > ${TMP}/listdir/.hidden`);
		const res = await handler.resolve(url("listdir"));
		// Listings are never editable.
		expect(res).toMatchObject({ isDirectory: true, immutable: true, contentType: "text/plain" });
		expect(res.sourcePath).toBeUndefined();
		const lines = res.content.split("\n");
		expect(lines[0]).toBe("sub/"); // directories sort first
		expect([...lines].sort()).toEqual([".hidden", "a.txt", "sub/"]); // dotfiles included via ls -A
	});

	it("refuses to write to a directory and cleans up its temp", async () => {
		await sh(`mkdir -p ${TMP}/wdir`);
		await expect(handler.write(url("wdir"), "x")).rejects.toThrow();
		// The directory stays intact, and the dir-error path removes the temp it created beside the destination.
		expect(await remote(`test -d ${TMP}/wdir && echo dir || echo notdir`)).toBe("dir");
		expect(await remote(`ls -A ${TMP} | grep -c "wdir.omp-tmp" || true`)).toBe("0");
	});

	// GNU `stat -c` is Linux-only; `ssh localhost` targets this same machine, so gate on the local platform.
	// Overwriting an existing regular file keeps its permission bits and inode rather than replacing it via temp+rename.
	it.skipIf(process.platform !== "linux")(
		"overwrites an existing regular file in place, preserving its mode and inode",
		async () => {
			const dest = `${TMP}/perm.txt`;
			await sh(`printf orig > ${dest}; chmod 600 ${dest}`);
			const inodeBefore = await remote(`stat -c %i ${dest}`);
			await handler.write(url("perm.txt"), "new\n");
			expect(await remote(`stat -c %a ${dest}`)).toBe("600");
			expect(await remote(`stat -c %i ${dest}`)).toBe(inodeBefore);
			expect(await read("perm.txt")).toBe("new\n");
		},
	);
});

describe.skipIf(!SSH_OK)("ssh:// through the real read/grep/write tools (localhost)", () => {
	const TMP = `/tmp/omp-ssh-tools-e2e-${process.pid}`;
	const session: ToolSession = {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
	};

	beforeAll(async () => {
		// Register built-in protocol handlers (incl. ssh) so the tools resolve ssh:// through the router.
		InternalUrlRouter.resetForTests();
		await sh(
			`mkdir -p ${TMP}; printf 'alpha\\n\\tbeta\\ngamma\\n' > ${TMP}/read.txt; awk 'BEGIN{print "ALPHALINE"; for(i=2;i<=9;i++)print "filler"i; print "OMEGALINE"}' > ${TMP}/range.txt`,
		);
	});
	afterAll(() => remote(`rm -rf ${TMP}`));
	beforeEach(mockEmptyHosts);
	afterEach(() => vi.restoreAllMocks());

	it("ReadTool reads a remote file full and by range", async () => {
		const tool = new ReadTool(session);
		const full = textOf(await tool.execute("r-full", { path: `ssh://localhost${TMP}/read.txt` }));
		for (const word of ["alpha", "beta", "gamma"]) expect(full).toContain(word);
		// `:1-1` plus the 3-line trailing context window covers lines 1-4; the line-10 OMEGALINE marker proves the
		// bounded range actually sliced.
		const range = textOf(await tool.execute("r-range", { path: `ssh://localhost${TMP}/range.txt:1-1` }));
		expect(range).toContain("ALPHALINE");
		expect(range).not.toContain("OMEGALINE");
	});

	it("GrepTool reports matches under the ssh:// URL with no scratch-temp leak", async () => {
		const result = await new GrepTool(session).execute("s", {
			pattern: "beta",
			path: `ssh://localhost${TMP}/read.txt`,
		});
		const out = textOf(result);
		expect(out).toContain("beta");
		// The resource is reported under its ssh:// URL, not a local scratch path.
		expect(result.details?.files).toContain(`ssh://localhost${TMP}/read.txt`);
		// The pure-virtual RE2 probe's scratch dir must never leak into text or metadata.
		expect(out).not.toContain("omp-search-probe");
		expect(JSON.stringify(result.details ?? {})).not.toContain("omp-search-probe");
	});

	it("WriteTool round-trips a remote file byte-exact, and refuses to overwrite a special file (FIFO)", async () => {
		const dest = `ssh://localhost${TMP}/wtool.txt`;
		await new WriteTool(session).execute("w", { path: dest, content: "hi\n\t!\n" });
		expect(await Bun.$`ssh -o BatchMode=yes localhost cat ${TMP}/wtool.txt`.text()).toBe("hi\n\t!\n");
		expect(textOf(await new ReadTool(session).execute("rb", { path: dest }))).toContain("hi");

		await sh(`rm -f ${TMP}/fifo; mkfifo ${TMP}/fifo`);
		await expect(
			new WriteTool(session).execute("wf", { path: `ssh://localhost${TMP}/fifo`, content: "x" }),
		).rejects.toThrow(/special file/i);
		expect(await remote(`test -p ${TMP}/fifo && echo fifo || echo other`)).toBe("fifo");
	});
});
