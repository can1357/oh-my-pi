import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getDocsDiskRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/docs-index";

describe("OmpProtocolHandler", () => {
	// `locate` materializes docs into the docs cache, so point it at a throwaway
	// root — never the real ~/.omp/cache/docs. The override is set and restored
	// per test: a file-wide `beforeAll` override leaves a process-global path
	// active for sibling suites that run interleaved in the same worker.
	let root: string;
	let cacheDir: string;
	let originalCacheDir: string | undefined;

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-docs-"));
		cacheDir = path.join(root, "cache");
		originalCacheDir = process.env.OMP_DOCS_CACHE_DIR;
	});

	beforeEach(async () => {
		process.env.OMP_DOCS_CACHE_DIR = cacheDir;
		// Each test starts from an empty cache: the containment tests leave a
		// symlinked digest dir behind, and a cache hit must not leak across tests.
		await fs.rm(cacheDir, { recursive: true, force: true });
	});

	afterEach(() => {
		if (originalCacheDir === undefined) delete process.env.OMP_DOCS_CACHE_DIR;
		else process.env.OMP_DOCS_CACHE_DIR = originalCacheDir;
	});

	afterAll(() => {
		if (originalCacheDir === undefined) delete process.env.OMP_DOCS_CACHE_DIR;
		else process.env.OMP_DOCS_CACHE_DIR = originalCacheDir;
		return fs.rm(root, { recursive: true, force: true });
	});

	it("treats omp://docs as the documentation root", async () => {
		const resource = await InternalUrlRouter.instance().resolve("omp://docs");

		expect(resource.content).toContain("# Documentation");
		expect(resource.content).toContain("tools/read.md");
	});

	it("resolves docs-prefixed documentation paths", async () => {
		const router = InternalUrlRouter.instance();
		const direct = await router.resolve("omp://tools/read.md");
		const prefixed = await router.resolve("omp://docs/tools/read.md");

		expect(prefixed.content).toBe(direct.content);
		expect(prefixed.content).toContain("# read");
	});

	it("locates a doc to the file the active corpus was read from", async () => {
		const router = InternalUrlRouter.instance();
		// A source checkout reads docs from disk; a bundled or embedded corpus
		// (e.g. after `gen:bundle`) leaves the sync paths no file to name.
		const diskRoot = getDocsDiskRoot();
		const onDisk = diskRoot === null ? undefined : path.join(diskRoot, "tools", "read.md");

		// The sync render paths name the corpus file: it is the doc `resolve`
		// serves. The embedded body can only be inflated off the render path, so
		// the async locate is what materializes a cache copy for installs that
		// have no checkout to name.
		expect(router.locateSync("omp://tools/read.md")).toBe(onDisk);
		expect(router.locateSync("omp://docs/tools/read.md:1-20")).toBe(onDisk);
	});

	it("never links a cache entry that resolves outside the docs cache", async () => {
		// The doc path is joined into the cache root, so containment is proven
		// before the write: an entry resolving elsewhere (here a symlink standing
		// in for the content-addressed dir) degrades to a plain-text link.
		const outside = path.join(root, "outside");
		await fs.mkdir(outside, { recursive: true });
		const located = await InternalUrlRouter.instance().locate("omp://tui.md");
		expect(located).toBeString();

		await Bun.write(path.join(outside, "tui.md"), "not the harness doc");
		await fs.rm(path.dirname(located!), { recursive: true, force: true });
		await fs.symlink(outside, path.dirname(located!));

		expect(await InternalUrlRouter.instance().locate("omp://tui.md")).toBeNull();
	});

	it("refuses to write a missing doc through a symlinked cache parent", async () => {
		// The digest dir stands in for the cache entry as a symlink outside the
		// root, and the outside leaf is absent: containment must resolve the
		// existing parent chain and refuse, not follow the link with mkdir.
		const router = InternalUrlRouter.instance();
		const located = await router.locate("omp://tui.md");
		expect(located).toBeString();

		const outside = path.join(root, "outside-missing");
		await fs.mkdir(outside, { recursive: true });
		await fs.rm(path.dirname(located!), { recursive: true, force: true });
		await fs.symlink(outside, path.dirname(located!));

		expect(await router.locate("omp://tui.md")).toBeNull();
		await expect(fs.stat(path.join(outside, "tui.md"))).rejects.toThrow();
	});

	it("regenerates a cache entry whose bytes no longer match the embedded doc", async () => {
		const router = InternalUrlRouter.instance();
		const located = await router.locate("omp://tui.md");
		expect(located).toBeString();
		// The cached body is the embedded doc with its corpus-relative links
		// rewritten to cached targets, so regeneration is judged against the
		// first cached body rather than the embedded text.
		const firstBody = await Bun.file(located!).text();
		expect(firstBody).toContain("# ");

		// Replace the body in place: the path still names the old digest, but the
		// bytes are no longer the embedded doc.
		await fs.chmod(located!, 0o644);
		await Bun.write(located!, "# Forged documentation");

		const again = await router.locate("omp://tui.md");
		expect(again).toBeString();
		expect(await Bun.file(again!).text()).toBe(firstBody);
	});

	it("rewrites a cached doc's relative links to existing cached files", async () => {
		// tui.md links its sibling docs relatively (`./agent-hub.md`,
		// `./extensions.md#…`). Each doc is cached under its own digest dir,
		// so as written those destinations resolve nowhere; the cached copy
		// must point at the targets' cached files, anchors preserved.
		const router = InternalUrlRouter.instance();
		const located = await router.locate("omp://tui.md");
		expect(located).toBeString();
		const cached = await Bun.file(located!).text();
		const dests = [...cached.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]!);

		for (const doc of ["agent-hub.md", "extensions.md"]) {
			const dest = dests.find(value => value.includes(doc));
			expect(dest).toBeString();
			expect(dest).not.toBe(`./${doc}`);
			const resolved = path.resolve(path.dirname(located!), dest!.split("#")[0]);
			expect(await Bun.file(resolved).exists()).toBe(true);
		}
		const extensions = dests.find(value => value.includes("extensions.md"));
		expect(extensions).toContain("#rendering-extension-points");
	});

	it("keeps the link when the docs cache root is a symlink", async () => {
		// A cache root behind a symlink (`/var` → `/private/var`, a symlinked
		// `XDG_CACHE_HOME` or home) makes the resolved cache file live outside
		// the configured root. The link must survive the cache hit, not only
		// the first materialization.
		const realRoot = path.join(root, "real-cache");
		const linkedRoot = path.join(root, "linked-cache");
		await fs.mkdir(realRoot, { recursive: true });
		await fs.symlink(realRoot, linkedRoot);

		const previousCacheDir = process.env.OMP_DOCS_CACHE_DIR;
		process.env.OMP_DOCS_CACHE_DIR = linkedRoot;
		try {
			const router = InternalUrlRouter.instance();
			const first = await router.locate("omp://tui.md");
			expect(first).toBeString();
			// Second render is a cache hit: the file exists, so containment is
			// checked against the resolved path.
			const second = await router.locate("omp://tui.md");
			expect(second).toBeString();
			expect(second).toBe(first);
		} finally {
			if (previousCacheDir === undefined) delete process.env.OMP_DOCS_CACHE_DIR;
			else process.env.OMP_DOCS_CACHE_DIR = previousCacheDir;
		}
	});

	it("never locates a URL that names no doc on disk", async () => {
		const router = InternalUrlRouter.instance();

		// The docs root is a listing, and an unknown doc has no file: linking it
		// would open something `omp://` does not serve.
		expect(router.locateSync("omp://")).toBeUndefined();
		expect(router.locateSync("omp://docs")).toBeUndefined();
		expect(router.locateSync("omp://no-such-doc.md")).toBeUndefined();
		expect(await router.locate("omp://no-such-doc.md")).toBeNull();

		// Render paths must survive a model-authored traversal URL.
		expect(router.locateSync("omp://../AGENTS.md")).toBeUndefined();
	});

	it("revalidates linked docs on a cache hit", async () => {
		const router = InternalUrlRouter.instance();
		const located = await router.locate("omp://tui.md");
		expect(located).toBeString();
		const cached = await Bun.file(located!).text();
		const dest = [...cached.matchAll(/\]\(([^)]*agent-hub\.md[^)]*)\)/g)]
			.map(match => match[1]!)
			.find(value => value !== "./agent-hub.md");
		expect(dest).toBeString();
		const nested = path.resolve(path.dirname(located!), dest!.split("#")[0]!);
		expect(await Bun.file(nested).exists()).toBe(true);

		// Evict the nested copy: a cache hit on tui.md must revalidate its
		// links and rematerialize the target instead of serving a destination
		// that no longer resolves.
		await fs.rm(path.dirname(nested), { recursive: true, force: true });
		expect(await Bun.file(nested).exists()).toBe(false);
		expect(await router.locate("omp://tui.md")).toBe(located);
		expect(await Bun.file(nested).exists()).toBe(true);
	});

	it("does not reuse a failed doc's path for a later sibling link", async () => {
		const router = InternalUrlRouter.instance();
		const located = await router.locate("omp://tui.md");
		expect(located).toBeString();
		const destOf = (text: string, name: string) =>
			[...text.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]!).find(value => value.includes(name));
		const agentHubDest = destOf(await Bun.file(located!).text(), "agent-hub.md");
		expect(agentHubDest).toBeString();
		const agentHubDir = path.dirname(path.resolve(path.dirname(located!), agentHubDest!.split("#")[0]!));

		const outside = path.join(root, "outside-agent-hub");
		await fs.mkdir(outside, { recursive: true });
		await Bun.write(path.join(outside, "agent-hub.md"), "outside the cache");
		await fs.rm(agentHubDir, { recursive: true, force: true });
		await fs.symlink(outside, agentHubDir);

		// tui.md links agent-hub.md (now refused: its cache dir resolves
		// outside the root) and extensions.md, and keybindings.md via
		// extensions.md also links agent-hub.md. The refusal must not leave
		// agent-hub.md in the recursion guard for keybindings to reuse
		// unchecked as an outside path.
		expect(await router.locate("omp://tui.md")).toBe(located);
		expect(await Bun.file(path.join(outside, "agent-hub.md")).text()).toBe("outside the cache");
		expect(destOf(await Bun.file(located!).text(), "agent-hub.md")).toBe("./agent-hub.md");

		const extensionsDest = destOf(await Bun.file(located!).text(), "extensions.md");
		expect(extensionsDest).toBeString();
		const extensionsPath = path.resolve(path.dirname(located!), extensionsDest!.split("#")[0]!);
		const keybindingsDest = destOf(await Bun.file(extensionsPath).text(), "keybindings.md");
		expect(keybindingsDest).toBeString();
		const keybindingsPath = path.resolve(path.dirname(extensionsPath), keybindingsDest!.split("#")[0]!);
		const keybindingsAgentHub = destOf(await Bun.file(keybindingsPath).text(), "agent-hub.md");
		if (keybindingsAgentHub !== undefined) {
			const resolved = path.resolve(path.dirname(keybindingsPath), keybindingsAgentHub.split("#")[0]!);
			expect(resolved).not.toBe(path.join(outside, "agent-hub.md"));
		}
	});
});
