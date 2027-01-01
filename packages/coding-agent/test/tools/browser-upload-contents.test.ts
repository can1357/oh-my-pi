import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { findFreeCdpPort, gracefulKillTreeOnce, waitForCdp } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { prepareElementUpload } from "@oh-my-pi/pi-coding-agent/tools/browser/interactions";
import { ensureChromiumExecutable, RENDERER_PRIORITY_ARGS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import {
	openUploadSource,
	sweepUploadStaging,
	type UploadRoute,
	UploadStaging,
} from "@oh-my-pi/pi-coding-agent/tools/browser/upload-files";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { ElementHandle, Page } from "puppeteer-core";
import { chromiumHost } from "../helpers/Ucodingagen3";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const html = `<!doctype html>
<style>button, #drop { display: block; margin: 8px; padding: 8px; }</style>
<input id="direct" type="file" multiple>
<input id="handle" type="file">
<div id="host"></div>
<button id="trigger" type="button">Upload</button><input id="trigger-input" type="file" hidden>
<button id="other" type="button">Upload another</button><input id="other-input" type="file" hidden>
<button id="swap" type="button">Upload, then swap</button><input id="swap-input" type="file" hidden>
<div id="drop">Drop files here</div>
<div id="inert">Not a drop zone</div>
<input id="folder" type="file" webkitdirectory>
<script>
window.composedInputs = [];
window.dropped = [];
const shadow = document.getElementById("host").attachShadow({ mode: "open" });
shadow.innerHTML = '<input id="shadow" type="file"><div id="shadow-drop">Drop files here</div>';
shadow.getElementById("shadow-drop").addEventListener("drop", event => {
  event.preventDefault();
  window.dropped = [...event.dataTransfer.files];
});
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => event.preventDefault());
document.addEventListener("input", event => composedInputs.push(event.composedPath()[0].id));
for (const id of ["trigger", "other"])
  document.getElementById(id).addEventListener("click", () => document.getElementById(id + "-input").click());
document.getElementById("swap").addEventListener("click", () => {
  const input = document.getElementById("swap-input");
  input.click();
  input.type = "text";
});
const drop = document.getElementById("drop");
drop.addEventListener("dragover", event => event.preventDefault());
drop.addEventListener("drop", event => {
  event.preventDefault();
  window.dropped = [...event.dataTransfer.files];
});
</script>`;

// A page that replaces the globals an upload builds its files with, as polyfills and monitoring scripts do.
const poisonedHtml = `${html}<script>
for (const name of ["DataTransfer", "File", "Event", "DragEvent", "atob"])
  window[name] = function () { throw new Error("the page replaced " + name); };
</script>`;

interface ProxyOptions {
	/** Drop the connection on a websocket message over this size, as the relay does at 256 MiB. */
	maxMessageBytes?: number;
	/** Answer `DOM.setFileInputFiles` with `Not allowed`, as Chrome does for a relay without file-URL access. */
	denyFilePaths?: boolean;
}

interface ProxiedSocket {
	path: string;
	upstream?: WebSocket;
	pending: (string | Buffer)[];
}

interface CdpProxy {
	port: number;
	/** `DOM.setFileInputFiles` requests seen, forwarded or refused. */
	filePathCalls: number;
	stop(): void;
}

const LARGE_MESSAGE_BYTES = 1024 * 1024;

/** Forward CDP to Chrome, applying `options` to what omp sends. */
function startCdpProxy(chromePort: number, options: ProxyOptions): CdpProxy {
	const proxy = { port: 0, filePathCalls: 0, stop: () => {} };
	const server = Bun.serve<ProxiedSocket>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req, server) {
			const { pathname } = new URL(req.url);
			if (server.upgrade(req, { data: { path: pathname, pending: [] } })) return undefined;
			const response = await fetch(`http://127.0.0.1:${chromePort}${pathname}`);
			const body = (await response.text()).replaceAll(`127.0.0.1:${chromePort}`, `127.0.0.1:${server.port}`);
			return new Response(body, { status: response.status, headers: { "content-type": "application/json" } });
		},
		websocket: {
			maxPayloadLength: options.maxMessageBytes ?? 512 * 1024 * 1024,
			open(ws) {
				const upstream = new WebSocket(`ws://127.0.0.1:${chromePort}${ws.data.path}`);
				ws.data.upstream = upstream;
				upstream.onopen = () => {
					for (const message of ws.data.pending.splice(0)) upstream.send(message);
				};
				upstream.onmessage = event => ws.send(event.data);
				upstream.onclose = () => ws.close();
			},
			async message(ws, message) {
				const size = typeof message === "string" ? message.length : message.byteLength;
				if (size < LARGE_MESSAGE_BYTES) {
					const text = typeof message === "string" ? message : message.toString();
					if (text.includes('"DOM.setFileInputFiles"')) {
						proxy.filePathCalls++;
						if (options.denyFilePaths) {
							const { id, sessionId } = JSON.parse(text) as { id: number; sessionId?: string };
							ws.send(JSON.stringify({ id, sessionId, error: { code: -32000, message: "Not allowed" } }));
							return;
						}
					}
				}
				const { upstream } = ws.data;
				if (upstream?.readyState === WebSocket.OPEN) upstream.send(message);
				else ws.data.pending.push(message);
			},
			close(ws) {
				ws.data.upstream?.close();
			},
		},
	});
	proxy.port = server.port ?? 0;
	proxy.stop = () => server.stop(true);
	return proxy;
}

let tempDir = "";
let site: Bun.Server<undefined> | undefined;
let url = "";

async function connected(route: UploadRoute, options: { page?: string; maxMessageBytes?: number } = {}) {
	const exe = await ensureChromiumExecutable();
	if (!exe) throw new Error("Expected a Chromium executable");
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-upload-connected-"));
	const port = await findFreeCdpPort();
	const child = Bun.spawn(
		[
			exe,
			"--headless=new",
			"--no-sandbox",
			"--no-first-run",
			"--use-mock-keychain",
			...RENDERER_PRIORITY_ARGS,
			`--user-data-dir=${root}`,
			`--remote-debugging-port=${port}`,
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "ignore" },
	);
	const proxy = startCdpProxy(port, { ...options, denyFilePaths: route === "contents" });
	const tab = chromiumHost("browser-upload-connected", tempDir).tab(`upload-${crypto.randomUUID()}`);
	const close = async () => {
		await tab.close().catch(() => undefined);
		proxy.stop();
		await gracefulKillTreeOnce(child.pid);
		await child.exited;
		await fs.rm(root, { recursive: true, force: true });
	};
	try {
		await waitForCdp(`http://127.0.0.1:${port}`, 15_000);
		await tab.open(`${url}${options.page ?? ""}`, { app: `http://127.0.0.1:${proxy.port}` });
	} catch (error) {
		await close();
		throw error;
	}
	return { run: (code: string, timeout = 15) => tab.run(code, timeout), proxy, [Symbol.asyncDispose]: close };
}

/** Write `size` random bytes to `file` and return their SHA-256. */
async function writeRandomFile(file: string, size: number): Promise<string> {
	const bytes = new Uint8Array(size);
	for (let offset = 0; offset < bytes.length; offset += 65_536)
		crypto.getRandomValues(bytes.subarray(offset, offset + 65_536));
	await Bun.write(file, bytes);
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function uploadCalls(file: string, targets: string[] = ["#direct", "#trigger", "#drop"]) {
	const argument = JSON.stringify(file);
	const calls = targets.map(target =>
		target === "#handle"
			? `async () => (await tab.waitFor("#handle")).uploadFile(${argument})`
			: `() => tab.uploadFile(${JSON.stringify(target)}, ${argument})`,
	);
	return `const errors = [];
		for (const upload of [${calls.join(",")}]) {
			try { await upload(); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
		}
		return errors;`;
}

const readDigests = `return await tab.evaluate(() => Promise.all([
	document.querySelector("#direct").files[0],
	document.querySelector("#trigger-input").files[0],
	window.dropped[0],
].map(async file => {
	const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
	return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
})));`;

beforeAll(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-upload-"));
	site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: req =>
			new Response(new URL(req.url).pathname === "/poisoned" ? poisonedHtml : html, {
				headers: { "content-type": "text/html" },
			}),
	});
	url = `http://127.0.0.1:${site.port}/`;
});

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	site?.stop(true);
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	// Connected tabs leave their staging folders for the sweep; this process made them.
	for (const name of await stagingFolders()) {
		if (name.startsWith(`omp-uploads-${process.pid}-`))
			await fs.rm(path.join(os.tmpdir(), name), { recursive: true, force: true });
	}
});

/** omp's upload staging folders now in the temp directory. */
async function stagingFolders(): Promise<Set<string>> {
	return new Set((await fs.readdir(os.tmpdir())).filter(name => name.startsWith("omp-uploads-")));
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser uploadFile into a browser omp did not launch", () => {
	describe.each(["paths", "contents"] as const)("on the %s route", route => {
		test("hands over each file as the user's own pick would, readable after the original is gone", async () => {
			const before = await stagingFolders();
			let created: string[] = [];
			{
				await using h = await connected(route);
				const { run, proxy } = h;
				const gone = path.join(tempDir, `gone-${route}.txt`);
				await Bun.write(gone, "gone soon");
				const modified = new Date("2020-01-02T03:04:05Z");
				await fs.utimes(gone, modified, modified);
				const errors = await run(
					uploadCalls(path.basename(gone), ["#direct", "#trigger", "#handle", "pierce/#shadow", "#drop"]),
				);
				expect(errors).toEqual([]);
				// Chrome reads a picked file lazily: the staged copy, or the contents, outlive the original.
				await fs.rm(gone);
				const received = await run(`return await tab.evaluate(async () => {
	const files = [
		document.querySelector("#direct").files[0],
		document.querySelector("#trigger-input").files[0],
		document.querySelector("#handle").files[0],
		document.querySelector("#host").shadowRoot.querySelector("#shadow").files[0],
		window.dropped[0],
	];
	return {
		files: await Promise.all(files.map(file => file.text().then(text => [file.name, text, file.type, file.lastModified], error => [error.name]))),
		composedInputs: window.composedInputs,
	};
});`);
				const expected = [path.basename(gone), "gone soon", "text/plain", modified.getTime()];
				expect(received).toEqual({
					files: [expected, expected, expected, expected, expected],
					composedInputs: ["direct", "trigger-input", "handle", "shadow"],
				});
				// The route check, then one call per path upload, versus only the refused route check.
				expect(proxy.filePathCalls).toBe(route === "paths" ? 6 : 1);
				created = [...(await stagingFolders())].filter(
					name => !before.has(name) && name.startsWith(`omp-uploads-${process.pid}-`),
				);
				// One folder for the tab's copies; the contents route copies nothing, so it makes none.
				expect(created).toHaveLength(route === "paths" ? 1 : 0);
			}
			// omp opened its own page in that browser and closed it with the tab, so its staged copies went too.
			const left = await stagingFolders();
			expect(created.filter(name => left.has(name))).toEqual([]);
		}, 60_000);

		test("fails a chooser upload whose input went away or another upload holds", async () => {
			await using h = await connected(route);
			const { run } = h;
			await Bun.write(path.join(tempDir, "alpha.txt"), "alpha");
			await Bun.write(path.join(tempDir, "beta.txt"), "beta");
			// The page swaps its input out from under the chooser. Two overlapping uploads would both take the first
			// chooser, so whichever reaches it second is refused and only the winner's input gets a file.
			const result =
				await run(`const message = outcome => outcome.status === "rejected" ? outcome.reason.message : "ok";
const swapped = await Promise.allSettled([tab.uploadFile("#swap", "alpha.txt")]);
const uploads = [["#trigger", "alpha.txt"], ["#other", "beta.txt"]];
const outcomes = await Promise.allSettled(uploads.map(([selector, file]) => tab.uploadFile(selector, file)));
const names = await tab.evaluate(() => ["#trigger-input", "#other-input"].map(id => [...document.querySelector(id).files].map(file => file.name)));
return {
	swapped: swapped.map(message),
	overlapping: outcomes.map((outcome, i) => ({ result: message(outcome), file: uploads[i][1], names: names[i] })),
};`);
			// `run` details carry the cell's return value untyped.
			const { swapped, overlapping } = result as {
				swapped: string[];
				overlapping: { result: string; file: string; names: string[] }[];
			};
			expect(swapped[0]).toContain("Node is not a file input element");
			const winner = overlapping.find(upload => upload.result === "ok");
			const loser = overlapping.find(upload => upload.result !== "ok");
			expect(winner?.names).toEqual(winner ? [winner.file] : ["no upload succeeded"]);
			expect(loser?.result).toContain("waits for its file chooser");
			expect(loser?.names).toEqual([]);
		}, 60_000);

		test("builds the files out of the page's reach, untyped when the extension names no type", async () => {
			await using h = await connected(route, { page: "poisoned" });
			const { run } = h;
			await Bun.write(path.join(tempDir, "notes"), "no extension");
			const errors = await run(uploadCalls("notes"));
			expect(errors).toEqual([]);
			const received = await run(`return await tab.evaluate(() => Promise.all([
	document.querySelector("#direct").files[0],
	document.querySelector("#trigger-input").files[0],
	window.dropped[0],
].map(async file => [await file.text(), file.type])));`);
			// A browser's own pick of a file whose extension names no MIME type reports an empty type.
			const file = ["no extension", ""];
			expect(received).toEqual([file, file, file]);
		}, 60_000);

		test("fails a drop that nothing on the page reads", async () => {
			await using h = await connected(route);
			const { run } = h;
			await Bun.write(path.join(tempDir, "alpha.txt"), "alpha");
			const result = await run(`const errors = [];
for (const selector of ["#inert", "pierce/#shadow-drop"]) {
	try { await tab.uploadFile(selector, "alpha.txt"); errors.push(null); }
	catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
}
return { errors, dropped: await tab.evaluate(() => window.dropped.map(file => file.name)) };`);
			// The document cancels the inert element's drop but never reads its files; the shadow root's zone does.
			expect(result).toEqual({
				errors: [expect.stringContaining("nothing on the page took the dropped files"), null],
				dropped: ["alpha.txt"],
			});
		}, 60_000);
	});

	test("stages a folder whole for a directory input", async () => {
		await using h = await connected("paths");
		const { run } = h;
		const folder = path.join(tempDir, "album");
		await Bun.write(path.join(folder, "one.txt"), "one");
		await Bun.write(path.join(folder, "nested", "two.txt"), "two");
		expect(await run(uploadCalls("album", ["#folder"]))).toEqual([]);
		const received = await run(`return await tab.evaluate(() => Promise.all(
	[...document.querySelector("#folder").files].map(async file => [file.webkitRelativePath, await file.text()]),
).then(files => files.sort()));`);
		// Chrome expands a folder path into its files, as it does for a user's pick of that folder.
		expect(received).toEqual([
			["album/nested/two.txt", "two"],
			["album/one.txt", "one"],
		]);
	}, 60_000);

	test("refuses a folder by name where the browser takes only contents", async () => {
		await using h = await connected("contents");
		const { run } = h;
		await Bun.write(path.join(tempDir, "refused-album", "one.txt"), "one");
		const errors = await run(uploadCalls("refused-album", ["#folder"]));
		expect(errors).toEqual([expect.stringContaining("refused-album is a folder")]);
	}, 60_000);

	test("streams contents in messages under the link's cap", async () => {
		// Just over one base64-encoded 8 MiB chunk, so a whole file in one message would not fit.
		const maxMessageBytes = 11 * 1024 * 1024;
		await using h = await connected("contents", { maxMessageBytes });
		const { run } = h;
		// Base64 in a single message would come to 4/3 of the file, over the cap.
		const digest = await writeRandomFile(path.join(tempDir, "large.bin"), 8.5 * 1024 * 1024);
		// Three uploads: the budget covers slow hosts, since this checks chunking, not throughput.
		const errors = await run(uploadCalls("large.bin"), 60);
		expect(errors).toEqual([]);
		expect(await run(readDigests)).toEqual([digest, digest, digest]);
	}, 120_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser uploadFile into a browser omp launched", () => {
	test("keeps a tab's staged copies when it moves to a new worker, and removes them with the page", async () => {
		const tab = chromiumHost("browser-upload-managed", tempDir).tab(`upload-managed-${crypto.randomUUID()}`);
		const before = await stagingFolders();
		await tab.open(url);
		try {
			const file = path.join(tempDir, "recycled.txt");
			await Bun.write(file, "outlives its worker");
			expect(await tab.run(uploadCalls("recycled.txt", ["#direct"]), 15)).toEqual([]);
			await fs.rm(file);
			// Request interception that cannot be reset after the run moves the tab to a new worker.
			const recycled = await tab.rawRun(
				`await page.setRequestInterception(true);
const client = page._client();
const send = client.send.bind(client);
client.send = (method, ...args) => (method === "Fetch.disable" ? Promise.withResolvers().promise : send(method, ...args));
return "done";`,
				15,
			);
			expect(JSON.stringify(recycled.content)).toContain("reattached to a new worker");
			expect(
				await tab.run(`return await tab.evaluate(() => document.querySelector("#direct").files[0].text());`, 15),
			).toBe("outlives its worker");
		} finally {
			await tab.close();
		}
		// omp closed the page it launched, the last reader of the copies.
		expect([...(await stagingFolders())].filter(folder => !before.has(folder))).toEqual([]);
	}, 60_000);
});

test("sweeps a staging folder a day after its last upload unless an open tab or a running omp owns it", async () => {
	const now = Date.now();
	const dayAgo = new Date(now - 25 * 60 * 60 * 1000);
	// No process has a pid this large; the parent of this test process is running.
	const folders = {
		open: [`omp-uploads-${process.pid}-sweep-open`, dayAgo],
		closed: [`omp-uploads-${process.pid}-sweep-closed`, dayAgo],
		orphaned: [`omp-uploads-99999999-sweep-orphaned`, dayAgo],
		otherOmp: [`omp-uploads-${process.ppid}-sweep-other`, dayAgo],
	} as const;
	for (const [name, modified] of Object.values(folders)) {
		const folder = path.join(os.tmpdir(), name);
		await fs.mkdir(folder, { recursive: true });
		await fs.utimes(folder, modified, modified);
	}
	try {
		await sweepUploadStaging(new Set([path.join(os.tmpdir(), folders.open[0])]), now);
		const left = await stagingFolders();
		expect(Object.values(folders).map(([name]) => left.has(name))).toEqual([true, false, false, true]);
	} finally {
		for (const [name] of Object.values(folders))
			await fs.rm(path.join(os.tmpdir(), name), { recursive: true, force: true });
	}
});

test("reports the type a browser's own pick would for the contents route", async () => {
	const files = { "a.bin": "application/octet-stream", "a.unknownext": "" };
	for (const name of Object.keys(files)) await Bun.write(path.join(tempDir, name), "x");
	const types = await Promise.all(
		Object.keys(files).map(async name => (await openUploadSource(path.join(tempDir, name))).info.type),
	);
	expect(types).toEqual(Object.values(files));
});

test("detaches a chooser session that attaches after the upload was cancelled", async () => {
	const { promise: attached, resolve: attach } = Promise.withResolvers<{ detach: () => Promise<void> }>();
	let detached = false;
	const controller = new AbortController();
	// Only what the chooser route touches before its session exists: the target's tag and session creation,
	// which the cancel interrupts.
	const page = {
		createCDPSession: () => {
			controller.abort();
			return attached;
		},
	} as unknown as Page;
	const handle = { evaluate: async () => ({ tag: "BUTTON", type: "" }) } as unknown as ElementHandle;
	const file = path.join(tempDir, "late.txt");
	await Bun.write(file, "late");
	const staging = new UploadStaging(path.join(tempDir, "late-staging"));
	await rejectionOf(prepareElementUpload(page, handle, [file], "upload", "contents", staging, controller.signal));
	attach({
		detach: async () => {
			detached = true;
		},
	});
	for (let turn = 0; turn < 5; turn++) await Promise.resolve();
	expect(detached).toBe(true);
});

/** Just enough of a page, button handle and CDP session for a click that never opens a file chooser. */
function chooserTestPage(options: { hangPress?: boolean; hangCleanup?: boolean; onMouseUp?: () => void }) {
	const sent: Array<{ method: string; params: unknown }> = [];
	let detachCount = 0;
	const never = new Promise<never>(() => {});
	const session = {
		once: () => undefined,
		send: (method: string, params?: unknown): Promise<unknown> => {
			sent.push({ method, params });
			const disable =
				method === "Page.setInterceptFileChooserDialog" &&
				(params as { enabled?: boolean } | undefined)?.enabled === false;
			return options.hangCleanup && disable ? never : Promise.resolve();
		},
		detach: (): Promise<void> => {
			detachCount++;
			return options.hangCleanup ? never : Promise.resolve();
		},
	};
	const watch = {
		evaluate: async (fn: (state: unknown) => unknown) => String(fn).includes("delivered"),
		dispose: async () => {},
	};
	const frame: { page: () => Page } = { page: () => page };
	const page: Page = {
		createCDPSession: async () => session,
		mainFrame: () => frame,
		frames: () => [frame],
		mouse: {
			move: async () => {},
			down: () => (options.hangPress ? never : Promise.resolve()),
			up: async () => {
				options.onMouseUp?.();
			},
		},
	} as unknown as Page;
	let reads = 0;
	const handle = {
		frame,
		boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 30 }),
		evaluate: async () => {
			reads++;
			if (reads === 1) return { tag: "BUTTON", type: "" };
			if (reads === 2) return undefined;
			return { ok: true, x: 10, y: 5 };
		},
		evaluateHandle: async () => watch,
	} as unknown as ElementHandle;
	return { page, handle, sent, detachCount: () => detachCount };
}

test("cell cancellation during the chooser wait aborts the upload and cleans up the chooser session", async () => {
	const action = new AbortController();
	const cell = new AbortController();
	const { page, handle, sent, detachCount } = chooserTestPage({
		onMouseUp: () => setTimeout(() => cell.abort(new Error("cell cancelled")), 10),
	});
	const file = path.join(tempDir, "cell-cancel.txt");
	await Bun.write(file, "cancel");
	const staging = new UploadStaging(path.join(tempDir, "cell-cancel-staging"));
	const error = (await rejectionOf(
		prepareElementUpload(page, handle, [file], "upload", "contents", staging, action.signal, cell.signal),
	)) as Error;
	expect(error.name).toBe("AbortError");
	expect(sent).toContainEqual({ method: "Page.setInterceptFileChooserDialog", params: { enabled: false } });
	expect(detachCount()).toBe(1);
});

test("an upload aborted on a stuck page does not wait for chooser cleanup before failing", async () => {
	const action = new AbortController();
	const cell = new AbortController();
	const { page, handle, sent, detachCount } = chooserTestPage({ hangPress: true, hangCleanup: true });
	setTimeout(() => action.abort(new Error("action deadline")), 60);
	const file = path.join(tempDir, "stuck-cleanup.txt");
	await Bun.write(file, "stuck");
	const staging = new UploadStaging(path.join(tempDir, "stuck-cleanup-staging"));
	const error = (await rejectionOf(
		withTimeout(
			prepareElementUpload(page, handle, [file], "upload", "contents", staging, action.signal, cell.signal),
			2_000,
			"Upload still waited on chooser cleanup after its action deadline",
		),
	)) as Error;
	expect(error.name).toBe("AbortError");
	expect(sent).toContainEqual({ method: "Page.setInterceptFileChooserDialog", params: { enabled: false } });
	expect(detachCount()).toBe(1);
});

/** A page whose route check reads its token through `read`, counting the checks. */
function routeCheckPage(read: (tokenPath: string) => Promise<string>): { page: Page; checks: () => number } {
	let checks = 0;
	let tokenPath = "";
	const input = {
		frame: {
			client: {
				send: async (_method: string, params: { files: string[] }) => {
					tokenPath = params.files[0] ?? "";
				},
			},
		},
		remoteObject: () => ({ objectId: "picker" }),
	};
	const picker = { asElement: () => input, evaluate: () => read(tokenPath), dispose: async () => {} };
	const realm = {
		evaluateHandle: async () => {
			checks++;
			return picker;
		},
	};
	const page = { mainFrame: () => ({ isolatedRealm: () => realm }) } as unknown as Page;
	return { page, checks: () => checks };
}

test("checks the upload route again after a check that decided nothing, and keeps a decided one", async () => {
	let attempt = 0;
	const { page, checks } = routeCheckPage(async tokenPath => {
		attempt++;
		// The first check's page navigates away mid-read; the next reads the token.
		if (attempt === 1) throw new Error("Execution context was destroyed");
		return await Bun.file(tokenPath).text();
	});
	const staging = new UploadStaging(path.join(tempDir, "route-staging"));
	expect(await staging.route(page)).toBe("contents");
	expect(await staging.route(page)).toBe("paths");
	expect(await staging.route(page)).toBe("paths");
	expect(checks()).toBe(2);
});

test("stages a symlinked file's contents, once while the file is unchanged", async () => {
	const target = path.join(tempDir, "link-target.txt");
	await Bun.write(target, "linked");
	const link = path.join(tempDir, "link.txt");
	await fs.symlink(target, link, "file");
	const staging = new UploadStaging(path.join(tempDir, "symlink-staging"));
	const [first] = await staging.stage([await openUploadSource(link)]);
	const [again] = await staging.stage([await openUploadSource(link)]);
	expect(again).toBe(first);
	// A copy that still pointed at the original would send the browser to it, and break once it is gone.
	expect((await fs.lstat(first!)).isSymbolicLink()).toBe(false);
	await fs.rm(target);
	expect(await Bun.file(first!).text()).toBe("linked");
	await Bun.write(target, "changed");
	await fs.utimes(target, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
	const [changed] = await staging.stage([await openUploadSource(link)]);
	expect(changed).not.toBe(first);
	expect(await Bun.file(changed!).text()).toBe("changed");
});

test("marks the staging folder used when an upload reuses a copy, so the sweep keeps it", async () => {
	const file = path.join(tempDir, "reused.txt");
	await Bun.write(file, "reused");
	const directory = path.join(os.tmpdir(), `omp-uploads-${process.pid}-reuse-${crypto.randomUUID().slice(0, 8)}`);
	const staging = new UploadStaging(directory);
	try {
		await staging.stage([await openUploadSource(file)]);
		const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
		await fs.utimes(directory, dayAgo, dayAgo);
		await staging.stage([await openUploadSource(file)]);
		// The tab was released after that upload; its page may still read the copy.
		await sweepUploadStaging(new Set());
		expect((await stagingFolders()).has(path.basename(directory))).toBe(true);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("stages a folder holding a link back to itself, leaving the loop out", async () => {
	const album = path.join(tempDir, "looped-album");
	await Bun.write(path.join(album, "nested", "one.txt"), "one");
	await fs.symlink(album, path.join(album, "nested", "loop"), "junction");
	const staging = new UploadStaging(path.join(tempDir, "loop-staging"));
	const [copy] = await staging.stage([await openUploadSource(album)]);
	expect(await Bun.file(path.join(copy!, "nested", "one.txt")).text()).toBe("one");
	expect(await fs.readdir(path.join(copy!, "nested"))).toEqual(["one.txt"]);
});
