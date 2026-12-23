import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import {
	InternalUrlRouter,
	posixCksum,
	RemoteEditConflictError,
	RemoteEditMissingError,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { InternalResource, InternalUrl, ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { StreamingEditGuard, type StreamGuardsHost } from "@oh-my-pi/pi-coding-agent/session/stream-guards";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import type { EditMode } from "@oh-my-pi/pi-coding-agent/edit";
import { TempDir } from "@oh-my-pi/pi-utils";

const text = (result: AgentToolResult<unknown>): string =>
	result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");

const HOME = "/home/u";

/** A fake remote host: its files, and every operation that would contact it. */
interface Remote {
	files: Map<string, string>;
	io: string[];
	/** Runs inside `update`, before its checksum comparison (a concurrent writer). */
	beforeUpdate?: () => void;
	/** Awaited before `locate` answers, when it returns a promise (a host lookup that never ends). */
	holdLocate?: (url: InternalUrl) => Promise<void> | undefined;
}

/**
 * A remote, handler-written text scheme like `ssh://`, backed by `remote.files`.
 * `/~/` paths sit below {@link HOME}, which the "host" reports only after a
 * home-relative request contacted it, as ssh:// caches it. Like ssh://, the
 * canonical URL keeps the authority as written, while the destination it
 * resolves to ignores the host's case.
 */
function registerRemote(remote: Remote): void {
	let homeKnown = false;
	const homeRelative = (url: InternalUrl) => {
		const raw = url.rawPathname ?? url.pathname;
		return raw === "/~" || raw.startsWith("/~/");
	};
	const absolute = (url: InternalUrl) => {
		const decoded = decodeURIComponent(url.rawPathname ?? url.pathname);
		return homeRelative(url) ? `${HOME}${decoded.slice(2)}` : decoded;
	};
	const canonical = (url: InternalUrl) => `remotetest://${url.rawHost || url.host}${absolute(url)}`;
	const destination = (url: InternalUrl, cwd: string | undefined) => `${cwd ?? ""}|${url.hostname.toLowerCase()}`;
	const handler: ProtocolHandler = {
		scheme: "remotetest",
		spec: {
			backing: "remote",
			selectors: "lines",
			immutable: false,
			write: { via: "handler", payload: "text", scope: "workspace", tier: () => "exec", edits: "update" },
		},
		async resolve(url: InternalUrl): Promise<InternalResource> {
			remote.io.push(`resolve ${url.href}`);
			if (homeRelative(url)) homeKnown = true;
			const content = remote.files.get(absolute(url));
			if (content === undefined) throw new Error(`missing ${url.pathname}`);
			return { url: url.href, content, contentType: "text/plain", size: Buffer.byteLength(content) };
		},
		async write(url: InternalUrl, content: string): Promise<void> {
			remote.io.push(`write ${url.href}`);
			remote.files.set(absolute(url), content);
		},
		edit: {
			// The "destination" an alias resolves to differs per project, like an `ssh.json` alias.
			async locate(url, context, options) {
				await remote.holdLocate?.(url);
				if (homeRelative(url) && !homeKnown) {
					if (options?.localOnly) return undefined;
					remote.io.push("home");
					homeKnown = true;
				}
				return { url: canonical(url), target: destination(url, context?.cwd), path: absolute(url) };
			},
			async fetch(url, context) {
				remote.io.push(`fetch ${canonical(url)}`);
				const content = remote.files.get(absolute(url));
				if (content === undefined) throw new RemoteEditMissingError(canonical(url));
				return {
					url: canonical(url),
					target: destination(url, context?.cwd),
					path: absolute(url),
					content,
					checksum: posixCksum(Buffer.from(content)),
				};
			},
			async update(url, content, checksum) {
				remote.io.push(`update ${canonical(url)}`);
				remote.beforeUpdate?.();
				const current = remote.files.get(absolute(url)) ?? "";
				if (posixCksum(Buffer.from(current)) !== checksum) throw new RemoteEditConflictError(canonical(url));
				remote.files.set(absolute(url), content);
			},
		},
	};
	InternalUrlRouter.instance().register(handler);
}

interface Preview {
	path?: string;
	displayPath?: string;
	diff?: string;
	error?: string;
	notice?: string;
}

const DEFERRED = "Preview deferred: fetched when the edit runs";

/** How many aborts `edit.streamingAbort` raises for the final preview `files`. */
function streamingAborts(files: Preview[]): number {
	let aborts = 0;
	const guard = new StreamingEditGuard({
		agent: { abort: () => aborts++ },
		settings: Settings.isolated({ "edit.streamingAbort": true }),
		sessionManager: { getCwd: () => process.cwd() },
		isDisposed: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		emitNotice() {},
		schedulePostPromptTask() {},
	} as unknown as StreamGuardsHost);
	guard.maybeAbort({
		type: "tool_stream_update",
		toolCallId: "guard",
		toolName: "edit",
		update: { generation: 1, streaming: false, files },
	});
	return aborts;
}

/**
 * Stream `args` into `tool` in small chunks and resolve with the final (untrimmed) preview's files.
 * `wire: "custom"` streams `args.input` verbatim, as the custom `apply_patch` wire does; JSON otherwise.
 */
async function streamPreview(
	tool: EditTool,
	toolCallId: string,
	args: Record<string, unknown>,
	wire: "json" | "custom" = "json",
): Promise<Preview[]> {
	const final = Promise.withResolvers<Preview[]>();
	const stream = tool.openArgStream({
		toolCallId,
		toolName: "edit",
		customWireName: wire === "custom" ? "apply_patch" : undefined,
		emit: update => {
			const batch = update as { streaming?: boolean; files?: Preview[] };
			if (batch.streaming === false) final.resolve(batch.files ?? []);
		},
	});
	const encoded = wire === "custom" ? String(args.input) : JSON.stringify(args);
	for (let offset = 0; offset < encoded.length; offset += 7) stream.push(encoded.slice(offset, offset + 7));
	stream.end(args);
	return final.promise;
}

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const header = (output: string) => output.split("\n")[0]!;

describe("edit on a remote handler-written URL", () => {
	const dirs: TempDir[] = [];
	afterEach(() => {
		// A timed-out fake-timer test never reaches its own `finally`.
		vi.useRealTimers();
		InternalUrlRouter.instance().unregister("remotetest");
		for (const dir of dirs.splice(0)) dir.removeSync();
	});

	function setup(shared?: Remote) {
		const dir = TempDir.createSync("omp-edit-remote-");
		dirs.push(dir);
		const remote: Remote = shared ?? { files: new Map(), io: [] };
		if (!shared) registerRemote(remote);
		const session = {
			cwd: dir.path(),
			hasUI: false,
			getSessionFile: () => path.join(dir.path(), "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir: () => path.join(dir.path(), "artifacts"),
			// Reads tag remote files and number their lines only in hashline display mode.
			settings: Settings.isolated({ "edit.mode": "hashline" }),
		} as unknown as ToolSession;
		const read = async (target: string) => text(await new ReadTool(session).execute("read", { path: target }));
		const edit = (mode: EditMode) => new EditTool(session, mode);
		// Mirrors outlive a test, so every test names its own remote files.
		const unique = crypto.randomUUID();
		const local = path.join(dir.path(), "local.txt");
		return { dir, remote, read, edit, unique, local };
	}

	it.each([
		{
			label: "the read's own spelling",
			file: (u: string) => `/tmp/${u}.py`,
			readPath: "host/tmp",
			editPath: "host/tmp",
			headerPath: "host/tmp",
		},
		// The read canonicalizes `~`; the canonical header's tag is honored under the `~` spelling too.
		{
			label: "a HOME-relative spelling",
			file: (u: string) => `${HOME}/${u}.py`,
			readPath: "host/~",
			editPath: "host/~",
			headerPath: `host${HOME}`,
		},
		{
			label: "an authority differing only in case",
			file: (u: string) => `/tmp/${u}.py`,
			readPath: "HOST/tmp",
			editPath: "host/tmp",
			headerPath: "HOST/tmp",
		},
	])(
		"previews against the read's mirror under $label and contacts the host only once the edit runs",
		async ({ file, readPath, editPath, headerPath }) => {
			const { remote, read, edit, unique } = setup();
			remote.files.set(file(unique), "def f():\n    return 1\n");
			const readHeader = header(await read(`remotetest://${readPath}/${unique}.py`));
			const tag = /#([0-9A-F]{4})\]$/.exec(readHeader)?.[1];
			expect(readHeader).toBe(`[remotetest://${headerPath}/${unique}.py#${tag}]`);
			remote.io.length = 0;

			const tool = edit("hashline");
			const args = { input: `[remotetest://${editPath}/${unique}.py#${tag}]\nPUT 2.=2:\n+    return 2\n` };
			const [preview] = await streamPreview(tool, "remote-preview", args);
			expect(preview?.diff).toContain("return 2");
			expect(remote.io).toEqual([]);

			const result = await tool.execute("remote-preview", args);
			expect(result.isError).not.toBe(true);
			expect(remote.files.get(file(unique))).toBe("def f():\n    return 2\n");
			const canonical = `remotetest://host${file(unique)}`;
			expect(remote.io).toEqual([`fetch ${canonical}`, `update ${canonical}`]);
		},
	);

	it.each([true, false])(
		"applies a judged edit of a remote file, which is no local target (read before: %p)",
		async readFirst => {
			const { remote, read, edit, unique } = setup();
			const file = `/tmp/${unique}.txt`;
			remote.files.set(file, "one\n");
			if (readFirst) await read(`remotetest://host${file}`);
			const tool = edit("replace");
			const args = { path: `remotetest://host${file}`, old_string: "one", new_string: "two" };

			const judgedTargets = await tool.findTargets(args);
			expect(judgedTargets).toEqual([]);
			const result = await tool.execute("judged", args, undefined, undefined, { judgedTargets } as never);

			expect(result.isError).not.toBe(true);
			expect(remote.files.get(file)).toBe("two\n");
		},
	);

	it("defers only the preview of a remote file it has no mirror for, then applies the whole batch", async () => {
		const { remote, read, edit, unique, local } = setup();
		await Bun.write(local, "one\n");
		remote.files.set(`${HOME}/${unique}.py`, "def f():\n    return 1\n");
		// Read by its absolute path, the file is edited by its HOME-relative spelling, which
		// names no mirror until the edit asks the host for HOME.
		const remoteTag = /#([0-9A-F]{4})\]/.exec(await read(`remotetest://host${HOME}/${unique}.py`))?.[1];
		const localHeader = header(await read(local));
		remote.io.length = 0;

		const tool = edit("hashline");
		const args = {
			input: `[remotetest://host/~/${unique}.py#${remoteTag}]\nPUT 2.=2:\n+    return 2\n${localHeader}\nPUT 1.=1:\n+two\n`,
		};
		const previews = await streamPreview(tool, "mixed", args);
		expect(remote.io).toEqual([]);
		// The deferred file shows a notice, not an error, so `edit.streamingAbort` does not
		// count it as a failed preview; the local file's preview renders.
		expect(previews).toHaveLength(2);
		const deferred = previews.find(file => file.path?.includes(`/~/${unique}.py`));
		expect([deferred?.notice, deferred?.error]).toEqual([DEFERRED, undefined]);
		expect(previews.find(file => file.diff !== undefined)?.diff).toContain("two");
		expect(streamingAborts(previews)).toBe(0);

		expect((await tool.execute("mixed", args)).isError).not.toBe(true);
		expect(remote.files.get(`${HOME}/${unique}.py`)).toBe("def f():\n    return 2\n");
		expect(await Bun.file(local).text()).toBe("two\n");
	});

	it.each([
		{ wire: "json", indent: "" },
		{ wire: "custom", indent: "" },
		// The parser trims an entry header, so an indented remote section is stripped the same way.
		{ wire: "json", indent: "  " },
	] as const)(
		"renders the local sections of an atomic apply_patch batch whose remote file has no mirror ($wire wire, indent '$indent')",
		async ({ wire, indent }) => {
			const { remote, edit, unique, local } = setup();
			await Bun.write(local, "one\n");
			remote.files.set(`/tmp/${unique}.txt`, "alpha\n");
			const args = {
				input: patch(
					`${indent}*** Update File: remotetest://host/tmp/${unique}.txt`,
					"@@",
					"-alpha",
					"+beta",
					`*** Update File: ${local}`,
					"@@",
					"-one",
					"+two",
				),
			};
			const tool = edit("apply_patch");
			const previews = await streamPreview(tool, "atomic", args, wire);
			expect(remote.io).toEqual([]);
			expect(previews).toHaveLength(2);
			expect(previews.find(file => file.diff !== undefined)?.diff).toContain("two");
			const deferred = previews.find(file => file.path === `remotetest://host/tmp/${unique}.txt`);
			expect([deferred?.notice, deferred?.error]).toEqual([DEFERRED, undefined]);
			expect(streamingAborts(previews)).toBe(0);

			expect((await tool.execute("atomic", args)).isError).not.toBe(true);
			expect(remote.files.get(`/tmp/${unique}.txt`)).toBe("beta\n");
			expect(await Bun.file(local).text()).toBe("two\n");
		},
	);

	it("keeps a deferred remote section whole when its context quotes the End Patch marker", async () => {
		const { remote, edit, unique, local } = setup();
		await Bun.write(local, "one\n");
		const url = `remotetest://host/tmp/${unique}.txt`;
		remote.files.set(`/tmp/${unique}.txt`, "*** End Patch\nalpha\n");
		const args = {
			input: patch(
				`*** Update File: ${local}`,
				"@@",
				"-one",
				"+two",
				`*** Update File: ${url}`,
				"@@",
				" *** End Patch",
				"-alpha",
				"+beta",
			),
		};
		const tool = edit("apply_patch");
		const previews = await streamPreview(tool, "end-context", args);
		expect(remote.io).toEqual([]);
		expect(previews).toHaveLength(2);
		expect(previews.find(file => file.diff !== undefined)?.diff).toContain("two");
		const deferred = previews.find(file => file.path === url);
		expect([deferred?.notice, deferred?.error]).toEqual([DEFERRED, undefined]);
		expect(streamingAborts(previews)).toBe(0);

		expect((await tool.execute("end-context", args)).isError).not.toBe(true);
		expect(remote.files.get(`/tmp/${unique}.txt`)).toBe("*** End Patch\nbeta\n");
		expect(await Bun.file(local).text()).toBe("two\n");
	});

	it("still emits the approval preview when recomputing an atomic patch never reports", async () => {
		const { remote, read, edit, unique } = setup();
		remote.files.set(`/tmp/${unique}-read.txt`, "one\n");
		remote.files.set(`/tmp/${unique}-unread.txt`, "alpha\n");
		await read(`remotetest://host/tmp/${unique}-read.txt`);
		// Once the unread file is deferred, every later lookup hangs. Only the pass that
		// recomputes the patch without the deferred section looks the read file up again.
		let deferring = false;
		const stuck = Promise.withResolvers<void>();
		const hang = Promise.withResolvers<void>();
		remote.holdLocate = url => {
			if (deferring) {
				stuck.resolve();
				return hang.promise;
			}
			if (url.pathname.endsWith(`${unique}-unread.txt`)) deferring = true;
			return undefined;
		};
		const args = {
			input: patch(
				`*** Update File: remotetest://host/tmp/${unique}-read.txt`,
				"@@",
				"-one",
				"+two",
				`*** Update File: remotetest://host/tmp/${unique}-unread.txt`,
				"@@",
				"-alpha",
				"+beta",
			),
		};
		const tool = edit("apply_patch");
		vi.useFakeTimers();
		let previews: Preview[];
		try {
			const preview = streamPreview(tool, "stuck", args);
			await stuck.promise;
			// Past the recomputing pass's bound (5 s): it is abandoned.
			vi.advanceTimersByTime(5_000);
			previews = await preview;
		} finally {
			vi.useRealTimers();
			hang.resolve();
		}
		// The engine's own batch goes out, its deferral as a notice.
		expect(previews.map(file => [file.notice, file.error])).toEqual([[DEFERRED, undefined]]);
		expect(streamingAborts(previews)).toBe(0);

		remote.holdLocate = undefined;
		expect((await tool.execute("stuck", args)).isError).not.toBe(true);
		expect(remote.files.get(`/tmp/${unique}-read.txt`)).toBe("two\n");
		expect(remote.files.get(`/tmp/${unique}-unread.txt`)).toBe("beta\n");
	});

	it.each([
		{
			op: "create",
			initial: undefined,
			section: (url: string) => [`*** Add File: ${url}`, "+new"],
			refusal: (url: string) =>
				`${url} does not exist, and remotetest:// files can only be updated in place, so edit cannot create it`,
		},
		{
			op: "delete",
			initial: "alpha\n",
			section: (url: string) => [`*** Delete File: ${url}`],
			refusal: (url: string) => `remotetest:// files can only be updated in place, so edit cannot delete ${url}`,
		},
	])("refuses a remote $op in the preview, and the batch writes nothing", async ({ initial, section, refusal }) => {
		const { remote, edit, unique, local } = setup();
		await Bun.write(local, "one\n");
		if (initial !== undefined) remote.files.set(`/tmp/${unique}.txt`, initial);
		const url = `remotetest://host/tmp/${unique}.txt`;
		const args = { input: patch(`*** Update File: ${local}`, "@@", "-one", "+two", ...section(url)) };
		const tool = edit("apply_patch");
		const previews = await streamPreview(tool, "refuse", args);
		expect(previews.some(file => file.error?.includes(refusal(url)))).toBe(true);

		const result = await tool.execute("refuse", args);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(refusal(url));
		expect(remote.io).toEqual([]);
		expect(remote.files.get(`/tmp/${unique}.txt`)).toBe(initial);
		expect(await Bun.file(local).text()).toBe("one\n");
	});

	it.each([
		// The parser trims an entry header.
		{ id: "indented", heredoc: false, lead: [], header: (url: string) => `  *** Add File: ${url}` },
		// Only `\r\n` is normalized; the parser trims a stray `\r` off the path.
		{ id: "stray-cr", heredoc: false, lead: [], header: (url: string) => `*** Add File: ${url}\r ` },
		// An indented header is a context line only inside an update, not after an add.
		{
			id: "after-add",
			heredoc: false,
			lead: ["*** Add File: fresh.txt", "+fresh"],
			header: (url: string) => `  *** Add File: ${url}`,
		},
		// The parser drops the wrapper; under mode apply_patch the payload is one either way.
		{
			id: "heredoc",
			heredoc: true,
			lead: [],
			header: (url: string) => `*** Add File: ${url}`,
		},
	])("refuses a remote create behind an unusual header ($id)", async ({ id, heredoc, lead, header }) => {
		const { remote, edit, unique, local } = setup();
		await Bun.write(local, "one\n");
		const path = `/tmp/${unique}.txt`;
		const url = `remotetest://host${path}`;
		remote.files.set(path, "alpha\n");
		const args = {
			input: patch(...lead, header(url), "+new", `*** Update File: ${local}`, "@@", "-one", "+two"),
		};
		if (heredoc) args.input = `<<EOF\n${args.input}\nEOF`;
		const tool = edit("apply_patch");
		const refusal = `remotetest:// files can only be updated in place, so edit cannot create it`;
		const previews = await streamPreview(tool, id, args);
		expect(previews.some(file => file.error?.includes(refusal))).toBe(true);

		const result = await tool.execute(id, args);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(refusal);
		expect(remote.io).toEqual([]);
		expect(remote.files.get(path)).toBe("alpha\n");
		expect(await Bun.file(local).text()).toBe("one\n");
	});

	it("updates a remote file whose update context quotes an Add File header for the same URL", async () => {
		const { remote, edit, unique } = setup();
		const path = `/tmp/${unique}.txt`;
		const url = `remotetest://host${path}`;
		remote.files.set(path, `*** Add File: ${url}\n`);
		const args = { input: patch(`*** Update File: ${url}`, "@@", ` *** Add File: ${url}`, "+tail") };
		const tool = edit("apply_patch");
		const previews = await streamPreview(tool, "context-header", args);
		expect(previews.map(file => file.notice)).toEqual([DEFERRED]);
		expect((await tool.execute("context-header", args)).isError).not.toBe(true);
		expect(remote.files.get(path)).toBe(`*** Add File: ${url}\ntail\n`);
	});

	it("updates a remote file when its raw replacement quotes an Add File header for the same URL", async () => {
		const { remote, edit, unique } = setup();
		const path = `/tmp/${unique}.txt`;
		const url = `remotetest://host${path}`;
		const literal = `*** Add File: ${url}\n*** Edit File: ${url}.old\n@@:open ${url}.quoted`;
		remote.files.set(path, "before\n");
		const args = {
			input: `@@:open ${JSON.stringify(url)}\n@@:find\nbefore\n@@:rep\n*** Add File: ${url}\n*** Edit File: ${url}.old\n\\@@:open ${url}.quoted`,
		};
		const tool = edit("sloppy");
		const previews = await streamPreview(tool, "raw-remote", args);
		expect(previews.map(file => file.notice)).toEqual([DEFERRED]);
		await tool.execute("raw-remote", args);
		expect(remote.files.get(path)).toBe(`${literal}\n`);
	});
	it("never resolves remote paths smuggled under a retired sloppy opener", async () => {
		const { remote, edit, unique } = setup();
		const path = `/tmp/${unique}.txt`;
		const url = `remotetest://host${path}`;
		remote.files.set(path, "before\n");
		const args = {
			input: `*** Edit File: ${url}\n*** Find\nbefore\n*** Replace\n@@:open ${url}\n@@:find\nbefore\n@@:rep\nafter`,
		};
		const tool = edit("sloppy");
		expect(tool.matcherPaths(args)).toBeUndefined();
		expect((await tool.execute("retired", args)).isError).toBe(true);
		expect(remote.io).toEqual([]);
		expect(remote.files.get(path)).toBe("before\n");
	});

	it("never previews against a mirror read for a URL that resolved to another destination", async () => {
		const first = setup();
		const second = setup(first.remote);
		const file = `/tmp/${first.unique}.py`;
		first.remote.files.set(file, "def f():\n    return 1\n");
		const readHeader = header(await first.read(`remotetest://host${file}`));
		first.remote.io.length = 0;

		// The second project resolves the same URL elsewhere: its preview waits for the
		// fetch instead of diffing the first project's copy.
		const args = { input: `${readHeader}\nPUT 2.=2:\n+    return 2\n` };
		const previews = await streamPreview(second.edit("hashline"), "other-target", args);
		expect(previews.map(file => [file.notice, file.error])).toEqual([[DEFERRED, undefined]]);
		expect(first.remote.io).toEqual([]);
	});

	it("mirrors a remote file whose name is not a valid local filename", async () => {
		const { remote, read, edit, unique } = setup();
		remote.files.set(`/tmp/${unique}-star*.txt`, "one\n");
		const readHeader = header(await read(`remotetest://host/tmp/${unique}-star%2A.txt`));
		expect(readHeader).toContain(`${unique}-star*.txt#`);

		const result = await edit("hashline").execute("star", { input: `${readHeader}\nPUT 1.=1:\n+two\n` });
		expect(result.isError).not.toBe(true);
		expect(remote.files.get(`/tmp/${unique}-star*.txt`)).toBe("two\n");
	});

	it("writes nothing when the remote file changed after the edit fetched it", async () => {
		const { remote, read, edit, unique } = setup();
		const file = `/tmp/${unique}.py`;
		remote.files.set(file, "def f():\n    return 1\n");
		const readHeader = header(await read(`remotetest://host${file}`));
		remote.beforeUpdate = () => remote.files.set(file, "def f():\n    return 3\n");

		const result = await edit("hashline").execute("conflict", { input: `${readHeader}\nPUT 2.=2:\n+    return 2\n` });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(`remotetest://host${file} changed on the remote host after this edit fetched it`);
		expect(text(result)).toContain(`Re-read remotetest://host${file} and retry the edit.`);
		expect(remote.files.get(file)).toBe("def f():\n    return 3\n");
	});

	it("reads a remote notebook as its cells and edits it by the read's line numbers", async () => {
		const { remote, read, edit, unique } = setup();
		const notebook = {
			cells: [{ cell_type: "code", metadata: {}, source: ["x = 1\n", "y = 2"], outputs: [], execution_count: null }],
			metadata: {},
			nbformat: 4,
			nbformat_minor: 5,
		};
		const url = `remotetest://host/tmp/${unique}.ipynb`;
		remote.files.set(`/tmp/${unique}.ipynb`, JSON.stringify(notebook, null, 1));
		expect(await read(`${url}:raw`)).toContain('"cell_type": "code"');
		const projected = await read(url);
		expect(projected).not.toContain("cell_type");
		expect(projected).toMatch(/2[^\n]*x = 1/);

		const result = await edit("hashline").execute("notebook", { input: `${header(projected)}\nPUT 2.=2:\n+x = 3\n` });
		expect(result.isError).not.toBe(true);
		const written = JSON.parse(remote.files.get(`/tmp/${unique}.ipynb`) ?? "{}") as typeof notebook;
		expect(written.cells[0]?.source).toEqual(["x = 3\n", "y = 2"]);
	});
});
