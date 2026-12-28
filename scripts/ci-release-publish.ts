#!/usr/bin/env bun
/**
 * Publish workspace packages.
 *
 * The default mode publishes public JS packages and the `@oh-my-pi/pi-natives`
 * core package. Generated native leaf packages are published separately with
 * `--native-leaf <tag>` from the release_binary matrix after that matrix entry
 * downloads the matching `.node` artifacts.
 *
 * For each public TypeScript package we:
 *   1. Emit `.d.ts` declarations into `dist/types/` so consumers get
 *      stable types regardless of their tsconfig `lib`.
 *   2. Rewrite `package.json` in place — every `types`/`exports[*].types`
 *      that points at `./src/*.ts(x)` is repointed to `./dist/types/*.d.ts`,
 *      `dist/types` (plus `dist/client` for `stats`) is added to `files`,
 *      and packages with a `publishBin` override get their `bin` swapped to
 *      the prepack bundle (coding-agent: `src/cli.ts` → `dist/cli.js`).
 *      Packages flagged `publishJs` (omptype) additionally emit transpiled
 *      per-module JS into `dist/js/` and get their runtime entries (`main`,
 *      `exports[*]` import paths) repointed there, with a `bun` condition
 *      keeping TS-source resolution for Bun consumers — so the published
 *      package runs on plain Node. The on-repo manifest keeps pointing at
 *      source so local dev and source installs (`bun link`,
 *      `install.sh --source`) work without a build.
 *   3. Pack with `bun pm pack` (resolves the `catalog:`/`workspace:`
 *      protocols npm cannot, and runs each package's `prepack` lifecycle),
 *      then publish the resolved tarball with `npm publish` — see
 *      `publishTargetJob` for why npm and not `bun publish`.
 *
 * Steps 1–2 run serially in dependency order: they rewrite manifests other
 * packages resolve through, and any failure there publishes nothing. Step 3
 * runs concurrently (`PUBLISH_CONCURRENCY`): packing starts immediately, but a
 * package publishes only after the workspace packages it depends on did; a
 * failed prerequisite blocks its dependents while unrelated packages still
 * publish. Output is printed per package and the process exits non-zero
 * listing the packages that failed or were blocked.
 *
 * Intended for CI. Mutates `package.json` in place — if you run this
 * locally, expect a dirty working tree and `git restore` after. Publishing
 * needs `OMP_NPM_NODE` (see `npmCommand`).
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { generateNpmPackages, LEAF_TARGETS } from "../packages/natives/scripts/gen-npm-packages.ts";
import { fixEmitExtensions } from "./fix-emit-extensions.ts";

export interface PublishPackage {
	dir: string;
	kind: "typescript" | "native";
	/** Extra build steps before manifest rewrite (e.g. esbuild bundles). */
	preBuild?: readonly (readonly string[])[];
	/** Extra entries to splice into `files`. */
	extraFiles?: readonly string[];
	/** Extra compiler invocations beyond `tsconfig.publish.json`. */
	extraTypeConfigs?: readonly string[];
	/**
	 * Also emit transpiled JS to `dist/js` (via `tsconfig.publish.js.json`)
	 * and repoint the published runtime entries there so the package runs on
	 * plain Node. Requires the package to be dependency-free of Bun APIs.
	 */
	publishJs?: boolean;
	/**
	 * `bin` map for the published manifest. The on-repo manifest points `bin`
	 * at TS source so source installs (`bun link`, `install.sh --source`) work
	 * without a build; publish swaps in the `prepack` bundle.
	 */
	publishBin?: Readonly<Record<string, string>>;
	/**
	 * Packages sharing a lock never run `bun pm pack` concurrently. Needed when
	 * one package's `prepack` rewrites files another package ships.
	 */
	packLock?: string;
}

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
interface JsonObject {
	[key: string]: JsonValue;
}
interface PackageManifest {
	[key: string]: JsonValue | undefined;
	name?: string;
	version?: string;
	private?: boolean;
	license?: string;
	files?: JsonValue[];
	optionalDependencies?: JsonObject;
}

const repoRoot = path.join(import.meta.dir, "..");
const isDryRun = process.argv.includes("--dry-run");
const MIT_LICENSE = "LICENSE";

/** Selects the legal payload contract for a publishable first-party package. */
function legalPayloadFiles(license: string | undefined): string[] {
	switch (license) {
		case "MIT":
			return [MIT_LICENSE];
		default:
			throw new Error(`Unsupported package license: ${license ?? "<missing>"}`);
	}
}

/**
 * Materialize the legal payload beside a package manifest before packing.
 * Package-local license files win; missing files fall back to the
 * repository payload so generated and source packages follow one contract.
 */
async function stageLegalPayloads(
	pkgDir: string,
	license: string | undefined,
	write: boolean,
	sourceRoot = repoRoot,
): Promise<string[]> {
	const files = legalPayloadFiles(license);
	for (const file of files) {
		const destination = path.join(pkgDir, file);
		if (await Bun.file(destination).exists()) continue;
		const source = path.join(sourceRoot, file);
		if (!(await Bun.file(source).exists())) {
			throw new Error(`Missing legal payload ${file} for ${path.relative(repoRoot, pkgDir)}`);
		}
		if (write) await fs.copyFile(source, destination);
	}
	return files;
}

function nativeLeafTagFromArgs(argv: readonly string[]): string | null {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--native-leaf") {
			const tag = argv[i + 1];
			if (!tag) throw new Error("--native-leaf requires a native target tag");
			return tag;
		}
		if (arg.startsWith("--native-leaf=")) return arg.slice("--native-leaf=".length);
	}
	return null;
}

const nativeLeafTag = nativeLeafTagFromArgs(process.argv.slice(2));
/**
 * Choose npm's dist-tag from a package manifest version. Unknown prereleases
 * are rejected rather than accidentally publishing them on the stable channel.
 */
function npmDistTag(version: string): string {
	if (/^\d+\.\d+\.\d+-canary\./.test(version)) return "canary";
	if (/^\d+\.\d+\.\d+-/.test(version)) {
		throw new Error(`Unsupported prerelease version for npm publish: ${version}`);
	}
	return "latest";
}

/**
 * coding-agent's `prepack` (`gen:bundle` → stats `gen:stats`) deletes and
 * rebuilds `packages/stats/dist/client` and fills
 * `packages/stats/src/embedded-client.generated.txt` until it resets it; the
 * stats tarball ships both, so the two packs must not overlap.
 */
const STATS_CLIENT_LOCK = "stats-client";

export const packages: PublishPackage[] = [
	{ dir: "packages/utils", kind: "typescript" },
	{ dir: "packages/wire", kind: "typescript" },
	{ dir: "packages/omptype", kind: "typescript", publishJs: true },
	{ dir: "packages/catalog", kind: "typescript" },
	{ dir: "packages/ai", kind: "typescript" },
	{ dir: "packages/natives", kind: "native" },
	{ dir: "packages/tui", kind: "typescript" },
	{ dir: "packages/mnemopi", kind: "typescript" },
	{ dir: "packages/snapcompact", kind: "typescript" },
	{
		dir: "packages/stats",
		kind: "typescript",
		preBuild: [["bun", "run", "build"]],
		extraFiles: ["dist/client"],
		extraTypeConfigs: ["tsconfig.publish.client.json"],
		packLock: STATS_CLIENT_LOCK,
	},
	{ dir: "packages/agent", kind: "typescript" },
	{
		dir: "packages/coding-agent",
		kind: "typescript",
		publishBin: { omp: "dist/cli.js" },
		packLock: STATS_CLIENT_LOCK,
	},
];

function rewriteSrcToTypes(value: string): string {
	if (!value.startsWith("./src/")) return value;
	const rel = value.slice("./src/".length).replace(/\.tsx?$/, "");
	return `./dist/types/${rel}.d.ts`;
}

function rewriteSrcToJs(value: string): string {
	if (!value.startsWith("./src/")) return value;
	const rel = value.slice("./src/".length).replace(/\.tsx?$/, "");
	return `./dist/js/${rel}.js`;
}

function rewriteExports(exports: JsonValue, publishJs: boolean): JsonValue {
	if (exports === null || typeof exports !== "object" || Array.isArray(exports)) return exports;
	const src = exports as JsonObject;
	const out: JsonObject = {};
	for (const key in src) {
		const val = src[key];
		if (publishJs && typeof val === "string" && val.startsWith("./src/")) {
			// String-form subpath (e.g. `"./*.js": "./src/*.ts"`): declarations
			// for TS, TS source for Bun, transpiled JS for everything else.
			out[key] = { types: rewriteSrcToTypes(val), bun: val, default: rewriteSrcToJs(val) };
			continue;
		}
		if (
			val !== null &&
			typeof val === "object" &&
			!Array.isArray(val) &&
			typeof (val as JsonObject).types === "string" &&
			((val as JsonObject).types as string).startsWith("./src/")
		) {
			const srcTypes = (val as JsonObject).types as string;
			if (publishJs) {
				// Condition order matters: `types` is TS-only, `bun` must win
				// over `default` for Bun consumers.
				out[key] = { types: rewriteSrcToTypes(srcTypes), bun: srcTypes, default: rewriteSrcToJs(srcTypes) };
			} else {
				const next: JsonObject = { ...(val as JsonObject) };
				next.types = rewriteSrcToTypes(srcTypes);
				out[key] = next;
			}
		} else {
			out[key] = val;
		}
	}
	return out;
}

/** Compute (and optionally write) the published manifest for a package. */
async function rewriteManifest(pkg: PublishPackage, write: boolean): Promise<PackageManifest> {
	const manifestPath = path.join(repoRoot, pkg.dir, "package.json");
	const manifest = (await Bun.file(manifestPath).json()) as PackageManifest;
	if (pkg.publishBin) manifest.bin = { ...pkg.publishBin };
	if (typeof manifest.types === "string" && manifest.types.startsWith("./src/")) {
		manifest.types = rewriteSrcToTypes(manifest.types);
	}
	if (pkg.publishJs && typeof manifest.main === "string") {
		manifest.main = rewriteSrcToJs(manifest.main);
	}
	if (manifest.exports !== undefined) manifest.exports = rewriteExports(manifest.exports, pkg.publishJs === true);
	const files = Array.isArray(manifest.files) ? [...manifest.files] : [];
	for (const legalFile of legalPayloadFiles(manifest.license)) {
		if (!files.includes(legalFile)) files.push(legalFile);
	}
	const hasDist = files.includes("dist");
	if (!hasDist && !files.includes("dist/types")) files.push("dist/types");
	if (pkg.publishJs && !hasDist && !files.includes("dist/js")) files.push("dist/js");
	for (const extra of pkg.extraFiles ?? []) {
		if (!hasDist && !files.includes(extra)) files.push(extra);
	}
	manifest.files = files;
	if (write) await Bun.write(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	return manifest;
}

async function preparePackage(pkg: PublishPackage): Promise<PackageManifest> {
	const pkgDir = path.join(repoRoot, pkg.dir);
	for (const argv of pkg.preBuild ?? []) {
		await $`${argv}`.cwd(pkgDir);
	}
	await $`bun x tsc -p tsconfig.publish.json`.cwd(pkgDir);
	for (const cfg of pkg.extraTypeConfigs ?? []) {
		await $`bun x tsc -p ${cfg}`.cwd(pkgDir);
	}
	if (pkg.publishJs) {
		await $`bun x tsc -p tsconfig.publish.js.json`.cwd(pkgDir);
	}
	const sourceManifest = (await Bun.file(path.join(pkgDir, "package.json")).json()) as PackageManifest;
	await stageLegalPayloads(pkgDir, sourceManifest.license, !isDryRun);
	// Both emits run under `moduleResolution: "Bundler"`, so relative
	// specifiers land extensionless — unresolvable for a `nodenext` consumer
	// (types) and for Node ESM at runtime (js). Rewrite them to explicit `.js`.
	await fixEmitExtensions(path.join(pkgDir, "dist/types"), ".d.ts");
	if (pkg.publishJs) {
		await fixEmitExtensions(path.join(pkgDir, "dist/js"), ".js");
	}
	return rewriteManifest(pkg, !isDryRun);
}

/**
 * Apply only the published `bin` rewrite to a package's working-tree
 * manifest. Used by `scripts/install-tests/run-ci.sh` to pack the coding
 * agent with its published topology (bin → prepack bundle) without running
 * the type-emission steps; the caller backs up and restores the manifest.
 */
export async function applyPublishBin(pkgRelDir: string, write: boolean): Promise<PackageManifest> {
	const pkg = packages.find(entry => entry.dir === pkgRelDir);
	if (!pkg?.publishBin) throw new Error(`No publishBin override declared for ${pkgRelDir}`);
	const manifestPath = path.join(repoRoot, pkgRelDir, "package.json");
	const manifest = (await Bun.file(manifestPath).json()) as PackageManifest;
	manifest.bin = { ...pkg.publishBin };
	if (write) await Bun.write(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	return manifest;
}

function buildNativeOptionalDependencies(version: string): JsonObject {
	const optionalDependencies: JsonObject = {};
	for (const target of LEAF_TARGETS) {
		optionalDependencies[`@oh-my-pi/pi-natives-${target.tag}`] = version;
	}
	return optionalDependencies;
}

/** The leaf versions the native core's published manifest pins. */
function nativeLeafSpecs(manifest: PackageManifest): PackageSpec[] {
	const specs: PackageSpec[] = [];
	const leaves = manifest.optionalDependencies ?? {};
	for (const name in leaves) specs.push({ name, version: String(leaves[name]) });
	return specs;
}

/** The WASM artifact the core package's `./wasm.wasm` export and `native/wasm.js` loader default point at. */
const WASM_ARTIFACT_REL = "native/pi_natives.wasm32-wasip1.wasm";

async function wasmArtifactPresent(pkgDir: string): Promise<boolean> {
	try {
		return (await fs.stat(path.join(pkgDir, WASM_ARTIFACT_REL))).size > 0;
	} catch {
		return false;
	}
}

/**
 * Build the WASM artifact when it is not already staged beside the loader.
 * The artifact is gitignored build output, so a fresh release checkout has
 * none; without this step the published manifest advertises `./wasm.wasm`
 * and `wasm.js` defaults to a file the tarball does not contain. A build
 * failure aborts the publish instead of shipping the broken export.
 */
async function ensureWasmArtifact(pkgDir: string): Promise<void> {
	if (await wasmArtifactPresent(pkgDir)) return;
	const addTarget = await $`rustup target add wasm32-wasip1`.quiet().nothrow();
	if (addTarget.exitCode !== 0) {
		throw new Error(
			`rustup target add wasm32-wasip1 failed (exit ${addTarget.exitCode}); cannot build ${WASM_ARTIFACT_REL} for the ./wasm.wasm export: ${addTarget.stderr.toString().trim()}`,
		);
	}
	const build = await $`bun run build:wasm`.cwd(pkgDir).nothrow();
	if (build.exitCode !== 0) {
		throw new Error(
			`bun run build:wasm failed (exit ${build.exitCode}); refusing to publish @oh-my-pi/pi-natives without ${WASM_ARTIFACT_REL}`,
		);
	}
	if (!(await wasmArtifactPresent(pkgDir))) {
		throw new Error(`build:wasm finished but ${WASM_ARTIFACT_REL} is missing or empty`);
	}
}

/** Prepares the native core manifest and legal payloads for publication. */
export async function prepareNativeCorePackage(
	pkgDir: string,
	write: boolean,
	{ buildWasm = true }: { buildWasm?: boolean } = {},
): Promise<PackageManifest> {
	const manifestPath = path.join(pkgDir, "package.json");
	const manifest = (await Bun.file(manifestPath).json()) as PackageManifest;
	if (typeof manifest.version !== "string") throw new Error(`Missing version in ${manifestPath}`);
	// The smoke pack in scripts/install-tests/run-ci.sh opts out: it proves the
	// published topology without paying for a wasm build, and the real
	// publish flow (prepareNativePackage) always builds.
	if (write && buildWasm) await ensureWasmArtifact(pkgDir);
	const legalFiles = await stageLegalPayloads(pkgDir, manifest.license, write);
	manifest.optionalDependencies = buildNativeOptionalDependencies(manifest.version);
	manifest.files = [
		"native/index.js",
		"native/index.d.ts",
		"native/browser.js",
		"native/browser.d.ts",
		"native/wasm.js",
		"native/wasm.d.ts",
		WASM_ARTIFACT_REL,
		"native/clipboard.js",
		"native/clipboard.d.ts",
		"native/clipboard.browser.js",
		"native/clipboard.browser.d.ts",
		"native/desktop.js",
		"native/desktop.d.ts",
		"native/desktop.browser.js",
		"native/desktop.browser.d.ts",
		"native/desktop-adapter.js",
		"native/desktop-adapter.d.ts",
		"native/version-sentinel.js",
		"native/version-sentinel.d.ts",
		"native/loader-state.js",
		"native/loader-state.d.ts",
		"native/file-poll.js",
		"native/file-poll.d.ts",
		"native/file-poll.browser.js",
		"native/file-poll.browser.d.ts",
		"native/path.js",
		"native/path.d.ts",
		"native/path.browser.js",
		"native/path.browser.d.ts",
		"native/sqlite-locks.js",
		"native/sqlite-locks.d.ts",
		"native/sqlite-locks.browser.js",
		"native/sqlite-locks.browser.d.ts",
		"native/vcs.js",
		"native/vcs.d.ts",
		"native/vcs.browser.js",
		"native/vcs.browser.d.ts",
		"native/embedded-addon.js",
		"README.md",
		"THIRD-PARTY-NOTICES.txt",
		...legalFiles,
	];
	if (write) await Bun.write(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	return manifest;
}

/**
 * Pack with `bun pm pack`, then publish the resolved tarball with `npm publish`.
 *
 * `bun pm pack` builds the tarball because it resolves the `catalog:` and
 * `workspace:` protocols (npm would ship them verbatim, producing
 * uninstallable manifests) and runs the `prepack` lifecycle, baking generated
 * sources (e.g. coding-agent's docs index) into the tarball.
 *
 * The tarball is handed to `npm publish` — not `bun publish` — because only the
 * npm CLI performs the OIDC trusted-publishing token exchange; `bun publish`
 * has no OIDC support (oven-sh/bun#22423). In CI that exchange is the only
 * credential: a package without this repo's trusted publisher
 * (scripts/setup-npm-trust.ts) fails to publish. npm enables provenance by
 * itself on that path.
 */
export interface PackedTarball {
	name: string;
	version: string;
	path: string;
}

/** Read the package identity npm will publish from the packed archive. */
export async function inspectPackedTarball(tarballPath: string): Promise<PackedTarball> {
	const extracted = await $`tar -xOzf ${tarballPath} package/package.json`.quiet().nothrow();
	if (extracted.exitCode !== 0) {
		throw new Error(`Could not read packed manifest from ${tarballPath}: ${extracted.stderr.toString().trim()}`);
	}
	const manifest = JSON.parse(extracted.stdout.toString()) as PackageManifest;
	if (typeof manifest.name !== "string" || typeof manifest.version !== "string") {
		throw new Error(`Packed manifest is missing name/version: ${tarballPath}`);
	}
	return { name: manifest.name, version: manifest.version, path: tarballPath };
}

/** Collects one package's output so concurrent publishes print as whole blocks. */
export type PublishLog = (line: string) => void;

/** Runs `fn` exclusively among callers sharing `key`; unkeyed callers never wait. */
export type KeyedMutex = <T>(key: string | undefined, fn: () => Promise<T>) => Promise<T>;

function createKeyedMutex(): KeyedMutex {
	const tails = new Map<string, Promise<void>>();
	return async (key, fn) => {
		if (key === undefined) return fn();
		const previous = tails.get(key) ?? Promise.resolve();
		const { promise: released, resolve: release } = Promise.withResolvers<void>();
		tails.set(key, released);
		await previous;
		try {
			return await fn();
		} finally {
			release();
		}
	};
}

/** One package version on the registry. */
export interface PackageSpec {
	name: string;
	version: string;
}

/** A prepared package whose manifest is final and whose tarball can be packed. */
interface PublishTarget {
	dir: string;
	name: string;
	version: string;
	packLock?: string;
	/** Workspace packages this one depends on; it publishes only after they did. */
	dependsOn?: readonly string[];
	/** Versions the registry must serve before this publishes (the native core's leaves). */
	awaitServed?: readonly PackageSpec[];
	/** Files the packed tarball must contain, or this job fails and blocks its dependents from publishing. */
	requiredPackedFiles?: readonly string[];
}

/** The registry installers resolve releases from (setup-node's `registry-url`). */
const NPM_REGISTRY = "https://registry.npmjs.org";

/**
 * How long the native core waits for its leaves. npm acknowledges a publish
 * before the registry lists the version: v19.4.7's 137 MB darwin-arm64 leaf
 * was listed ~25 minutes after its `npm publish` returned (issue #22042).
 */
const SERVED_TIMEOUT_MS = 60 * 60_000;
const SERVED_POLL_MS = 30_000;

/**
 * Whether the registry serves `spec` to installers: the abbreviated packument
 * `bun install`/`npm install` read lists the version, and its tarball
 * downloads. Network failures count as not served yet.
 */
export async function isServedByRegistry(spec: PackageSpec, registry = NPM_REGISTRY): Promise<boolean> {
	try {
		const metadata = await fetch(`${registry}/${spec.name.replace("/", "%2F")}`, {
			headers: { accept: "application/vnd.npm.install-v1+json" },
		});
		if (!metadata.ok) return false;
		const body = (await metadata.json()) as { versions?: Record<string, { dist?: { tarball?: string } }> };
		const tarball = body.versions?.[spec.version]?.dist?.tarball;
		if (!tarball) return false;
		return (await fetch(tarball, { method: "HEAD" })).ok;
	} catch {
		return false;
	}
}

/**
 * Poll until the registry serves every spec, so a package never goes live
 * before the versions its installs resolve.
 *
 * @throws when specs are still unserved after `timeoutMs`; the error lists them.
 */
export async function waitUntilServed(
	specs: readonly PackageSpec[],
	log: PublishLog,
	{ registry = NPM_REGISTRY, timeoutMs = SERVED_TIMEOUT_MS, pollMs = SERVED_POLL_MS } = {},
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let pending = specs;
	let reported = "";
	while (true) {
		const served = await Promise.all(pending.map(spec => isServedByRegistry(spec, registry)));
		pending = pending.filter((_, index) => !served[index]);
		if (pending.length === 0) return;
		const names = pending.map(spec => `${spec.name}@${spec.version}`).join(", ");
		if (Date.now() >= deadline) throw new Error(`registry does not serve ${names} yet`);
		if (names !== reported) log(`Waiting for the registry to serve ${names}…`);
		reported = names;
		await Bun.sleep(pollMs);
	}
}

/**
 * npm's command line, run under the Node.js binary named by `OMP_NPM_NODE`.
 * A package script started with `bun run` finds Bun's `node` shim first on
 * PATH (bunfig `run.bun`), and npm under Bun ran out of memory building the
 * publish body of the 141 MB linux-x64 leaf (v19.4.0). CI exports
 * setup-node's binary before `bun run` shadows it.
 *
 * @throws when `OMP_NPM_NODE` is unset or npm is not on PATH.
 */
function npmCommand(): string[] {
	const node = Bun.env.OMP_NPM_NODE;
	if (!node) throw new Error("OMP_NPM_NODE is unset; point it at the Node.js binary npm must run under");
	const npm = Bun.which("npm");
	if (!npm) throw new Error("npm is not on PATH");
	return [node, npm];
}

/**
 * One package as a two-phase publish job: `pack` builds the tarball (safe to
 * run before prerequisites publish), `publish` pushes it to npm, and `discard`
 * drops the tarball when a prerequisite failed and nothing is published.
 */
function publishTargetJob(target: PublishTarget, packLocks: KeyedMutex): PublishJob {
	const { dir, name, version } = target;
	let packDir: string | undefined;
	let packed: PackedTarball | undefined;
	const discard = async (): Promise<void> => {
		if (packDir) await fs.rm(packDir, { recursive: true, force: true });
		packDir = undefined;
	};
	return {
		name,
		dependsOn: target.dependsOn,
		async pack(log) {
			if (isDryRun) {
				log(
					`DRY RUN bun pm pack && npm publish --access public --tag ${npmDistTag(version)} (${path.relative(repoRoot, dir)})`,
				);
				return;
			}
			log(`Packing ${name}…`);
			packDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pack-"));
			const destination = packDir;
			// The tarball lands in a private temp dir, so the lock only needs to cover packing.
			const result = await packLocks(target.packLock, () =>
				$`bun pm pack --quiet --destination ${destination}`.cwd(dir).quiet().nothrow(),
			);
			const packOutput = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
			if (result.exitCode !== 0) {
				if (packOutput) log(packOutput);
				await discard();
				throw new Error(`bun pm pack exited with ${result.exitCode}`);
			}
			const tarball = (await fs.readdir(destination)).find(entry => entry.endsWith(".tgz"));
			if (!tarball) {
				await discard();
				throw new Error(`bun pm pack produced no tarball for ${name} (${path.relative(repoRoot, dir)})`);
			}
			packed = await inspectPackedTarball(path.join(destination, tarball));
			if (target.requiredPackedFiles?.length) {
				const listing = await $`tar -tzf ${path.join(destination, tarball)}`.quiet().nothrow();
				if (listing.exitCode !== 0) {
					await discard();
					throw new Error(`Could not list packed tarball for ${name}: ${listing.stderr.toString().trim()}`);
				}
				const entries = new Set(
					listing.stdout
						.toString()
						.split("\n")
						.map(entry => entry.trim())
						.filter(Boolean),
				);
				for (const file of target.requiredPackedFiles) {
					if (!entries.has(`package/${file}`)) {
						await discard();
						throw new Error(
							`Packed tarball for ${name} is missing ${file}, advertised by its exports; refusing to publish`,
						);
					}
				}
			}
		},
		async publish(log) {
			if (isDryRun) return;
			if (!packed) throw new Error(`${name} was not packed`);
			try {
				const tag = npmDistTag(packed.version);
				const npm = npmCommand();
				// Preflight the exact packed version so reruns skip deterministically.
				// Fail open on lookup errors; only a confirmed published version may skip publishing.
				const preflight = await $`${npm} view ${`${packed.name}@${packed.version}`} version`.quiet().nothrow();
				if (preflight.exitCode === 0 && preflight.stdout.toString().trim()) {
					log(`Skipping ${packed.name} (version already published)`);
					return;
				}
				if (target.awaitServed) await waitUntilServed(target.awaitServed, log);
				log(`Publishing ${packed.name}…`);
				const result = await $`${npm} publish ${packed.path} --access public --tag ${tag}`.quiet().nothrow();
				const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
				if (output) log(output);
				if (result.exitCode !== 0) {
					// A concurrent publisher may win after the preflight.
					if (isVersionAlreadyPublished(output)) {
						log(`Skipping ${packed.name} (version already published)`);
						return;
					}
					throw new Error(`npm publish exited with ${result.exitCode}`);
				}
			} finally {
				await discard();
			}
		},
		discard,
	};
}

/**
 * npm's existing-version machine codes across supported CLI generations, plus
 * npm 11's registry-precheck prose when it emits no machine code.
 */
export function isVersionAlreadyPublished(output: string): boolean {
	return (
		/npm (?:error|err!) code (E409|EPUBLISHCONFLICT)\b/i.test(output) ||
		/you cannot publish over (?:the )?previously published versions?\b/i.test(output)
	);
}

interface PublishJob {
	name: string;
	/** Names of jobs that must publish successfully first; unknown names are ignored. */
	dependsOn?: readonly string[];
	/** Optional work that may run before prerequisites publish (packing). */
	pack?(log: PublishLog): Promise<void>;
	publish(log: PublishLog): Promise<void>;
	/** Called instead of `publish` when a prerequisite failed. */
	discard?(): Promise<void>;
}

/** FIFO counting semaphore: at most `limit` sections run at once. */
function createSemaphore(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: Array<() => void> = [];
	return async fn => {
		if (active >= limit) {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiting.push(resolve);
			await promise;
		} else {
			active++;
		}
		try {
			return await fn();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}

function assertAcyclic(jobs: readonly PublishJob[]): void {
	const byName = new Map(jobs.map(job => [job.name, job]));
	const state = new Map<string, "visiting" | "done">();
	const visit = (name: string, chain: string[]): void => {
		const seen = state.get(name);
		if (seen === "done") return;
		if (seen === "visiting") throw new Error(`publish dependency cycle: ${[...chain, name].join(" -> ")}`);
		state.set(name, "visiting");
		for (const dep of byName.get(name)?.dependsOn ?? []) if (byName.has(dep)) visit(dep, [...chain, name]);
		state.set(name, "done");
	};
	for (const job of jobs) visit(job.name, []);
}

/**
 * Run every job concurrently with at most `concurrency` pack/publish sections
 * in flight. A job publishes only after each `dependsOn` job published; if a
 * prerequisite failed, the dependent is discarded and reported failed rather
 * than published against a version that does not exist. Unrelated siblings of
 * a failure still run. Waiting on prerequisites holds no slot, so the declared
 * order does not need to be topological. Each job's output is buffered and
 * written as one block when it settles. Returns failed job names in input order.
 */
async function runPublishJobs(
	jobs: readonly PublishJob[],
	concurrency: number,
	write: (block: string) => void = block => process.stdout.write(block),
): Promise<string[]> {
	assertAcyclic(jobs);
	const slot = createSemaphore(Math.max(1, concurrency));
	const settled = new Map(jobs.map(job => [job.name, Promise.withResolvers<boolean>()]));
	const failed = new Set<PublishJob>();
	const runJob = async (job: PublishJob): Promise<void> => {
		const lines: string[] = [];
		const log: PublishLog = line => lines.push(line);
		let ok = false;
		try {
			const { pack } = job;
			if (pack) await slot(() => pack(log));
			const prerequisites = (job.dependsOn ?? []).filter(dep => dep !== job.name && settled.has(dep));
			const outcomes = await Promise.all(prerequisites.map(dep => settled.get(dep)!.promise));
			const blocked = prerequisites.filter((_, index) => !outcomes[index]);
			if (blocked.length > 0) {
				await job.discard?.();
				throw new Error(`not published: prerequisite ${blocked.join(", ")} failed`);
			}
			await slot(() => job.publish(log));
			ok = true;
		} catch (err) {
			failed.add(job);
			lines.push(`FAILED ${job.name}: ${err instanceof Error ? err.message : String(err)}`);
		}
		write(`── ${job.name} ──\n${lines.map(line => `${line}\n`).join("")}`);
		settled.get(job.name)!.resolve(ok);
	};
	await Promise.all(jobs.map(runJob));
	return jobs.filter(job => failed.has(job)).map(job => job.name);
}

/** Bounded so concurrent `bun pm pack` prepack builds do not starve the runner. */
const PUBLISH_CONCURRENCY = 6;

async function publishNativeLeafPackage(tag: string): Promise<string[]> {
	const pkg = packages.find(candidate => candidate.kind === "native");
	if (!pkg) throw new Error("No native package configured");
	const pkgDir = path.join(repoRoot, pkg.dir);
	const coreManifest = (await Bun.file(path.join(pkgDir, "package.json")).json()) as PackageManifest;
	if (typeof coreManifest.version !== "string") throw new Error(`Missing version in ${pkg.dir}/package.json`);
	await stageLegalPayloads(pkgDir, coreManifest.license ?? "MIT", !isDryRun);
	const leaves = await generateNpmPackages({
		packageDir: pkgDir,
		dryRun: isDryRun,
		version: coreManifest.version,
		tags: [tag],
	});
	const leaf = leaves[0];
	if (!leaf) throw new Error(`No native leaf generated for ${tag}`);
	const target: PublishTarget = { dir: leaf.dir, name: leaf.manifest.name, version: leaf.manifest.version };
	return runPublishJobs([publishTargetJob(target, createKeyedMutex())], 1);
}

async function prepareNativePackage(pkg: PublishPackage): Promise<PackageManifest> {
	const manifest = await prepareNativeCorePackage(path.join(repoRoot, pkg.dir), !isDryRun);
	if (isDryRun) {
		console.log(`DRY RUN native core manifest rewrite (${pkg.dir})`);
		console.log(
			JSON.stringify({ optionalDependencies: manifest.optionalDependencies, files: manifest.files }, null, "\t"),
		);
	}
	return manifest;
}

/** Workspace dependency names a published manifest declares. */
function workspaceDependencies(manifest: PackageManifest): string[] {
	const names = new Set<string>();
	for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
		const deps = manifest[field];
		if (deps && typeof deps === "object" && !Array.isArray(deps)) {
			for (const name of Object.keys(deps)) names.add(name);
		}
	}
	return [...names];
}

/**
 * Prepare every package serially in declared order — manifest rewrites change
 * what later packages' type emits resolve — then pack and publish
 * concurrently, each package only after the workspace packages it depends on
 * published. Any prepare failure publishes nothing: an unprepared package's
 * dependents would otherwise ship against a missing version. Returns the
 * failed package names/dirs.
 */
async function publishWorkspacePackages(): Promise<string[]> {
	const failed: string[] = [];
	const prepared: { target: PublishTarget; prepack: boolean; manifest: PackageManifest }[] = [];
	for (const pkg of packages) {
		try {
			const manifest = pkg.kind === "native" ? await prepareNativePackage(pkg) : await preparePackage(pkg);
			const name = manifest.name ?? path.basename(pkg.dir);
			const version = manifest.version;
			if (typeof version !== "string") throw new Error(`Missing version in ${pkg.dir}/package.json`);
			if (manifest.private) {
				console.log(`Skipping ${name} (private)`);
				continue;
			}
			prepared.push({
				target: {
					dir: path.join(repoRoot, pkg.dir),
					name,
					version,
					packLock: pkg.packLock,
					awaitServed: pkg.kind === "native" ? nativeLeafSpecs(manifest) : undefined,
					requiredPackedFiles: pkg.kind === "native" ? [WASM_ARTIFACT_REL] : undefined,
				},
				prepack: typeof (manifest.scripts as JsonObject | undefined)?.prepack === "string",
				manifest,
			});
		} catch (err) {
			console.error(`FAILED preparing ${pkg.dir}: ${err instanceof Error ? err.message : String(err)}`);
			failed.push(pkg.dir);
		}
	}
	if (failed.length > 0) {
		console.error("Publishing nothing: every package must prepare before any publishes.");
		return failed;
	}
	const publishing = new Set(prepared.map(({ target }) => target.name));
	for (const entry of prepared) {
		entry.target.dependsOn = workspaceDependencies(entry.manifest).filter(name => publishing.has(name));
	}
	// Packages with a prepack build (coding-agent's CLI bundle) dominate wall time; start them first.
	const ordered = prepared.toSorted((a, b) => Number(b.prepack) - Number(a.prepack));
	const packLocks = createKeyedMutex();
	return runPublishJobs(
		ordered.map(({ target }) => publishTargetJob(target, packLocks)),
		PUBLISH_CONCURRENCY,
	);
}

if (import.meta.main) {
	const failed = nativeLeafTag ? await publishNativeLeafPackage(nativeLeafTag) : await publishWorkspacePackages();
	if (failed.length > 0) {
		console.error(`Failed to publish ${failed.length} package(s): ${failed.join(", ")}`);
		process.exit(1);
	}
}
