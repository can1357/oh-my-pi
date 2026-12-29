import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type BuildHost,
	downloadBuildFile,
	fetchBuild,
	isMuslLinuxForTest,
	OMP_BUILD,
	parseBuildAnswer,
	resolveBuildHost,
} from "@oh-my-pi/pi-coding-agent/cli/build-service";
import {
	type BuildManifest,
	encodeBuildManifest,
	verifyBuildManifest,
} from "@oh-my-pi/pi-coding-agent/cli/build-manifest";
import { TempDir, VERSION } from "@oh-my-pi/pi-utils";
import {
	type SignedManifestOptions,
	signManifestBytes,
	signedManifestRoutes,
	TEST_RELEASE_KEY,
	UNTRUSTED_KEY,
} from "./build-manifest-fixture";

const fileName = "omp-darwin-arm64";
const host: BuildHost = { target: "macos-arm64", asset: "darwin-arm64", windows: false };
const sha = (text: string) => Bun.SHA256.hash(text, "hex");

/** A well-formed `latest` answer, with `overrides` merged over the top level. */
function answer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		build: { id: "20261011-120000-abcdef0", version: "18.8.9", channel: "stable" },
		file: { name: fileName, platform: "macos", arch: "arm64", kind: "binary", size: 205_765_664, sha256: sha("new") },
		download: "https://r2.test/omp/18.8.9/omp-darwin-arm64?X-Amz-Signature=x",
		patch: {
			format: "file",
			from: "20261001-120000-1234567",
			from_sha256: sha("old"),
			size: 6_700_636,
			sha256: sha("patch"),
			url: "https://r2.test/patches/p?X-Amz-Signature=y",
		},
		...overrides,
	};
}

describe("build service answers", () => {
	it("keeps a complete file patch and the version the check named as installed", () => {
		const parsed = parseBuildAnswer(answer(), OMP_BUILD, host, "18.8.8");

		expect(parsed).toEqual({
			version: "18.8.9",
			file: { name: fileName, size: 205_765_664, sha256: sha("new") },
			download: "https://r2.test/omp/18.8.9/omp-darwin-arm64?X-Amz-Signature=x",
			patch: {
				fromSha256: sha("old"),
				fromVersion: "18.8.8",
				size: 6_700_636,
				sha256: sha("patch"),
				url: "https://r2.test/patches/p?X-Amz-Signature=y",
			},
		});
	});

	const file = (fields: Record<string, unknown>) => ({ file: { ...(answer().file as object), ...fields } });
	const patch = (fields: Record<string, unknown>) => ({ patch: { ...(answer().patch as object), ...fields } });
	const parse = (body: Record<string, unknown>) => parseBuildAnswer(body, OMP_BUILD, host);

	it.each([
		[file({ sha256: sha("new").toUpperCase() }), "invalid sha256"],
		[file({ sha256: "abc" }), "invalid sha256"],
		[file({ size: 0 }), "invalid size"],
		[file({ name: "omp-darwin-x64" }), "omp-darwin-x64 is not omp-darwin-arm64"],
		[{ download: "http://r2.test/omp" }, "no HTTPS download"],
		[{ build: { version: "latest" } }, "no valid version"],
	])("rejects an answer that cannot be installed safely (%j)", (overrides, error) => {
		expect(() => parse(answer(overrides))).toThrow(error);
	});

	it.each([patch({ url: undefined }), patch({ format: "tree" }), patch({ url: "http://r2.test/p" })])(
		"installs the whole file when the patch is incomplete or not a file patch (%j)",
		overrides => {
			expect(parse(answer(overrides)).patch).toBeUndefined();
		},
	);
});

describe("build service targets", () => {
	it("maps platform, architecture, and libc to the service target and omp's release file name", () => {
		const resolve = (platform: NodeJS.Platform, arch: string, musl: boolean) => {
			const resolved = resolveBuildHost(platform, arch, musl);
			return { target: resolved.target, fileName: OMP_BUILD.fileName(resolved, "18.8.9") };
		};
		expect(resolve("darwin", "arm64", false)).toEqual({ target: "macos-arm64", fileName: "omp-darwin-arm64" });
		expect(resolve("linux", "x64", true)).toEqual({ target: "linux-musl-x86_64", fileName: "omp-linux-musl-x64" });
		expect(resolve("linux", "arm64", false)).toEqual({ target: "linux-arm64", fileName: "omp-linux-arm64" });
		expect(resolve("win32", "x64", false)).toEqual({ target: "windows-x86_64", fileName: "omp-windows-x64.exe" });
	});

	it.each([
		// An installed musl loader must not turn a glibc host into a musl one.
		["ldd (Ubuntu GLIBC 2.39-0ubuntu8.7) 2.39", false],
		["musl libc (x86_64)", true],
	])("classifies ldd output %j as musl=%p", (lddOutput, musl) => {
		expect(isMuslLinuxForTest({ platform: "linux", alpineRelease: false, lddOutput })).toBe(musl);
	});

	// An `ldd` wrapper sharing omp's session can take the terminal's foreground and get omp stopped (#24605).
	it.skipIf(process.platform !== "linux")("reads musl from an ldd kept outside omp's terminal session", async () => {
		using dir = TempDir.createSync("@omp-ldd-");
		const sessionFile = path.join(dir.path(), "session");
		const ldd = path.join(dir.path(), "ldd");
		// Like musl's ldd: the version goes to stderr with a failing exit code.
		await Bun.write(
			ldd,
			`#!/bin/sh
read -r _ _ _ _ _ session _ < /proc/self/stat
echo "$$ $session" > "$LDD_SESSION_FILE"
echo "musl libc (x86_64)" >&2
exit 1
`,
		);
		await fs.chmod(ldd, 0o755);

		// The host is detected once per process, so detect it in a fresh one.
		const probe = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { currentBuildHost } from "@oh-my-pi/pi-coding-agent/cli/build-service";
				console.log((await currentBuildHost()).target);`,
			],
			{
				cwd: import.meta.dir,
				env: { ...process.env, PATH: `${dir.path()}:${process.env.PATH}`, LDD_SESSION_FILE: sessionFile },
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		const target = (await probe.stdout.text()).trim();
		expect(await probe.exited).toBe(0);
		expect(target).toStartWith("linux-musl-");

		const [pid, session] = (await Bun.file(sessionFile).text()).trim().split(" ");
		expect(session).toBe(pid);
	});
});

describe("fetchBuild", () => {
	const previousUrl = process.env.PI_BUILD_URL;
	/** omp, trusting the test release key instead of Stencil's. */
	const product = { ...OMP_BUILD, trustedKeys: [TEST_RELEASE_KEY] };
	const origin = "https://build.stencil.so";
	const signedSha = sha("signed");

	afterEach(() => {
		if (previousUrl === undefined) delete process.env.PI_BUILD_URL;
		else process.env.PI_BUILD_URL = previousUrl;
	});

	function manifest(overrides: Partial<BuildManifest> = {}): BuildManifest {
		return {
			product: "omp",
			version: "18.8.9",
			channel: "stable",
			source: `can1357/oh-my-pi@${"a".repeat(40)}`,
			files: [
				{ name: fileName, target: "macos-arm64", size: 205_765_664, sha256: signedSha },
				{ name: "omp-linux-x64", target: "linux-x86_64", size: 1, sha256: sha("linux") },
			],
			...overrides,
		};
	}

	/** A build service answering `body` for API requests and serving `signed`'s manifest files. */
	function service(
		body: Record<string, unknown>,
		signed: BuildManifest | null = manifest(),
		options?: SignedManifestOptions,
		requests: string[] = [],
	) {
		const routes = signed ? signedManifestRoutes(origin, signed, options) : new Map<string, Buffer>();
		return async (input: string | URL | Request) => {
			const url = String(input);
			requests.push(url);
			if (url.includes("/api/")) return Response.json(body);
			const file = routes.get(url);
			return file ? new Response(file) : new Response("not found", { status: 404 });
		};
	}

	it("asks the configured origin for the channel's newest build, naming the installed version", async () => {
		process.env.PI_BUILD_URL = "https://build.test/";
		const requests: Array<{ url: string; userAgent: string | null; signal: AbortSignal | null | undefined }> = [];
		const routes = signedManifestRoutes("https://build.test", manifest());

		// A canary check may be answered with a newer stable build.
		const build = await fetchBuild(
			{ channel: "canary" },
			{
				product,
				host,
				fromVersion: "18.8.8",
				fetchImpl: async (input, init) => {
					const url = String(input);
					requests.push({ url, userAgent: new Headers(init?.headers).get("User-Agent"), signal: init?.signal });
					return url.includes("/api/") ? Response.json(answer()) : new Response(routes.get(url));
				},
			},
		);

		expect(requests[0]).toEqual({
			url: "https://build.test/api/products/omp/latest/macos-arm64?channel=canary&from_version=18.8.8",
			userAgent: `omp/${VERSION}`,
			signal: expect.any(AbortSignal),
		});
		expect(requests.slice(1).map(request => request.url)).toEqual([...routes.keys()]);
		expect(build.patch?.fromVersion).toBe("18.8.8");
	});

	it("asks for one exact version without a channel", async () => {
		delete process.env.PI_BUILD_URL;
		const requests: string[] = [];

		await fetchBuild(
			{ version: "18.8.9" },
			{ product, host, fetchImpl: service(answer(), manifest(), {}, requests) },
		);

		expect(requests[0]).toBe("https://build.stencil.so/api/products/omp/versions/18.8.9/macos-arm64");
	});

	it("names the target when nothing is published for it", async () => {
		await expect(
			fetchBuild(
				{ channel: "stable" },
				{ host, fetchImpl: async () => Response.json({ error: "no_build" }, { status: 404 }) },
			),
		).rejects.toThrow("No omp stable build for macos-arm64 is published");
	});

	it("encodes manifests in the line layout the install scripts read by position", () => {
		expect(encodeBuildManifest(manifest({ files: [manifest().files[0]!] })).toString()).toBe(
			`product omp\nversion 18.8.9\nchannel stable\nsource can1357/oh-my-pi@${"a".repeat(40)}\n` +
				`file ${signedSha} 205765664 macos-arm64 omp-darwin-arm64\n`,
		);
	});

	it("reads lines in any order and skips keys added after this reader", () => {
		const lines = encodeBuildManifest(manifest()).toString().split("\n").slice(0, -1);
		const [header, files] = [lines.slice(0, 4), lines.slice(4)];
		const bytes = Buffer.from(`notes later-addition here\n${[...files, ...header.reverse()].join("\n")}\n`);

		const parsed = verifyBuildManifest(bytes, signManifestBytes(bytes), [TEST_RELEASE_KEY]);

		expect(parsed).toEqual(manifest());
	});

	it.each([
		["a repeated version", (text: string) => `${text}version 18.8.10\n`],
		["a file listed twice", (text: string) => `${text}file ${signedSha} 1 linux-arm64 omp-darwin-arm64\n`],
		["no source", (text: string) => text.replace(/^source .*\n/m, "")],
		["CRLF line endings", (text: string) => text.replaceAll("\n", "\r\n")],
		["no final newline", (text: string) => text.slice(0, -1)],
		["a double space", (text: string) => text.replace("version ", "version  ")],
		["a malformed file line", (text: string) => text.replace(" 205765664 ", " 0205765664 ")],
	])("refuses a signed manifest with %s", (_case, edit) => {
		const bytes = Buffer.from(edit(encodeBuildManifest(manifest()).toString()));

		expect(() => verifyBuildManifest(bytes, signManifestBytes(bytes), [TEST_RELEASE_KEY])).toThrow("manifest");
	});

	it("takes the file's size and SHA-256 from the signed manifest, not the service", async () => {
		delete process.env.PI_BUILD_URL;
		const signed = manifest({
			files: [{ name: fileName, target: "macos-arm64", size: 1234, sha256: signedSha }],
		});

		const build = await fetchBuild({ channel: "stable" }, { product, host, fetchImpl: service(answer(), signed) });

		expect(build.file).toEqual({ name: fileName, size: 1234, sha256: signedSha });
	});

	it("drops a patch that is not smaller than the signed file", async () => {
		delete process.env.PI_BUILD_URL;
		const signed = manifest({
			files: [{ name: fileName, target: "macos-arm64", size: 6_700_636, sha256: signedSha }],
		});

		const build = await fetchBuild({ channel: "stable" }, { product, host, fetchImpl: service(answer(), signed) });

		expect(build.patch).toBeUndefined();
	});

	it("refuses an omp build Stencil's release key did not sign", async () => {
		delete process.env.PI_BUILD_URL;
		const forged = { ...answer(), build: { id: "x", version: "99.99.99", channel: "stable" } };

		await expect(
			fetchBuild({ channel: "stable" }, { host, fetchImpl: service(forged, manifest({ version: "99.99.99" })) }),
		).rejects.toThrow("Refusing omp 99.99.99");
	});

	it.each<[string, Record<string, unknown>, BuildManifest | null, SignedManifestOptions | undefined, string]>([
		["no signed manifest", answer(), null, undefined, "has no signed manifest"],
		["a signature by another key", answer(), manifest(), { key: UNTRUSTED_KEY }, "does not verify"],
		[
			"manifest bytes changed after signing",
			answer(),
			manifest(),
			{ tamper: bytes => Buffer.from(bytes.toString().replace(signedSha, sha("evil"))) },
			"does not verify",
		],
		[
			"another product's manifest",
			answer(),
			manifest({ product: "abkit" }),
			{ servedAs: { product: "omp" } },
			"not omp",
		],
		[
			"an older signed manifest replayed as a newer version",
			{ ...answer(), build: { id: "x", version: "18.8.10", channel: "stable" } },
			manifest({ version: "18.8.9" }),
			{ servedAs: { version: "18.8.10" } },
			"not the answered 18.8.10",
		],
		["a canary build on the stable channel", answer(), manifest({ channel: "canary" }), undefined, "not stable"],
		[
			"no file for this host",
			answer(),
			manifest({ files: [{ name: "omp-linux-x64", target: "linux-x86_64", size: 1, sha256: sha("linux") }] }),
			undefined,
			"lists no omp-darwin-arm64 for macos-arm64",
		],
	])("refuses a build with %s", async (_case, body, signed, options, message) => {
		delete process.env.PI_BUILD_URL;

		await expect(
			fetchBuild({ channel: "stable" }, { product, host, fetchImpl: service(body, signed, options) }),
		).rejects.toThrow(message);
	});

	it("refuses an exact-version request answered with another signed version", async () => {
		delete process.env.PI_BUILD_URL;
		const other = { ...answer(), build: { id: "x", version: "18.8.10", channel: "stable" } };

		await expect(
			fetchBuild(
				{ version: "18.8.9" },
				{ product, host, fetchImpl: service(other, manifest({ version: "18.8.10" })) },
			),
		).rejects.toThrow("not the requested 18.8.9");
	});
});

describe("downloadBuildFile", () => {
	const url = "https://r2.test/omp-linux-x64";
	const content = "verified binary";
	const sha256 = Bun.SHA256.hash(content, "hex");
	let temp: TempDir | undefined;

	afterEach(async () => {
		await temp?.remove();
		temp = undefined;
	});

	async function target(): Promise<string> {
		temp = await TempDir.create("omp-build-download-");
		return path.join(temp.path(), "omp-linux-x64");
	}

	/** A body that serves one pull at a time (no read-ahead). */
	const lazyBody = (pull: (controller: ReadableStreamDefaultController<Uint8Array>) => void) =>
		new Response(new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }));

	it("writes a download only after its size and digest match", async () => {
		const targetPath = await target();

		await downloadBuildFile({
			url,
			targetPath,
			size: Buffer.byteLength(content),
			sha256,
			fetchImpl: async () => new Response(content),
		});

		expect(await Bun.file(targetPath).text()).toBe(content);
	});

	it("reports cumulative bytes per chunk, ending at the full size", async () => {
		const chunks = ["verified ", "binary"];
		const received: number[] = [];

		await downloadBuildFile({
			url,
			targetPath: await target(),
			size: Buffer.byteLength(content),
			sha256,
			fetchImpl: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							const chunk = chunks.shift();
							if (chunk === undefined) controller.close();
							else controller.enqueue(new TextEncoder().encode(chunk));
						},
					}),
				),
			onProgress: bytes => received.push(bytes),
		});

		expect(received).toEqual([9, 15]);
	});

	it("aborts the response stream as soon as it exceeds the expected size", async () => {
		const targetPath = await target();
		let pulls = 0;
		const fetchImpl = async () =>
			lazyBody(controller => {
				pulls++;
				controller.enqueue(new Uint8Array(pulls === 1 ? 2 : 1));
				if (pulls === 2) controller.close();
			});

		await expect(downloadBuildFile({ url, targetPath, size: 1, sha256, fetchImpl })).rejects.toThrow(
			"received at least 2",
		);
		expect(pulls).toBe(1);
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	it("wraps a timeout during body streaming with a friendly message", async () => {
		const targetPath = await target();
		const fetchImpl = async () =>
			lazyBody(controller => {
				controller.enqueue(new Uint8Array(1));
				controller.error(new DOMException("The operation timed out.", "TimeoutError"));
			});

		await expect(
			downloadBuildFile({ url, targetPath, size: Buffer.byteLength(content), sha256, fetchImpl }),
		).rejects.toThrow(`Timed out downloading ${url} after 15 minutes`);
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	it.each([
		[Buffer.byteLength(content) + 1, sha256, "size mismatch"],
		[Buffer.byteLength(content), Bun.SHA256.hash("different binary", "hex"), "digest mismatch"],
	])("removes a download whose size or digest does not match (%p)", async (size, digest, error) => {
		const targetPath = await target();
		await expect(
			downloadBuildFile({ url, targetPath, size, sha256: digest, fetchImpl: async () => new Response(content) }),
		).rejects.toThrow(error);
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});
});
