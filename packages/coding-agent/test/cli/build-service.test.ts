import { afterEach, describe, expect, it } from "bun:test";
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
import { TempDir, VERSION } from "@oh-my-pi/pi-utils";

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
		expect(resolve("android", "arm64", false)).toEqual({ target: "android-arm64", fileName: "omp-android-arm64" });
		expect(() => resolveBuildHost("android", "x64", false)).toThrow("only arm64 is supported");
	});

	it.each([
		// An installed musl loader must not turn a glibc host into a musl one.
		["ldd (Ubuntu GLIBC 2.39-0ubuntu8.7) 2.39", false],
		["musl libc (x86_64)", true],
	])("classifies ldd output %j as musl=%p", (lddOutput, musl) => {
		expect(isMuslLinuxForTest({ platform: "linux", alpineRelease: false, lddOutput })).toBe(musl);
	});
});

describe("fetchBuild", () => {
	const previousUrl = process.env.PI_BUILD_URL;

	afterEach(() => {
		if (previousUrl === undefined) delete process.env.PI_BUILD_URL;
		else process.env.PI_BUILD_URL = previousUrl;
	});

	it("asks the configured origin for the channel's newest build, naming the installed version", async () => {
		process.env.PI_BUILD_URL = "https://build.test/";
		const requests: Array<{ url: string; userAgent: string | null; signal: AbortSignal | null | undefined }> = [];

		const build = await fetchBuild(
			{ channel: "canary" },
			{
				host,
				fromVersion: "18.8.8",
				fetchImpl: async (input, init) => {
					requests.push({
						url: String(input),
						userAgent: new Headers(init?.headers).get("User-Agent"),
						signal: init?.signal,
					});
					return Response.json(answer());
				},
			},
		);

		expect(requests).toEqual([
			{
				url: "https://build.test/api/products/omp/latest/macos-arm64?channel=canary&from_version=18.8.8",
				userAgent: `omp/${VERSION}`,
				signal: expect.any(AbortSignal),
			},
		]);
		expect(build.patch?.fromVersion).toBe("18.8.8");
	});

	it("asks for one exact version without a channel", async () => {
		delete process.env.PI_BUILD_URL;
		let url = "";

		await fetchBuild(
			{ version: "18.8.9" },
			{
				host,
				fetchImpl: async input => {
					url = String(input);
					return Response.json(answer());
				},
			},
		);

		expect(url).toBe("https://build.stencil.so/api/products/omp/versions/18.8.9/macos-arm64");
	});

	it("rejects when no build is published", async () => {
		await expect(
			fetchBuild(
				{ channel: "stable" },
				{ host, fetchImpl: async () => Response.json({ error: "no_build" }, { status: 404 }) },
			),
		).rejects.toThrow();
	});

	it("uses Android's current host for update requests and the Android artifact", async () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
		if (!platformDescriptor || !archDescriptor) throw new Error("process platform or arch descriptor is unavailable");
		const requests: string[] = [];

		try {
			Object.defineProperty(process, "platform", { ...platformDescriptor, value: "android" });
			Object.defineProperty(process, "arch", { ...archDescriptor, value: "arm64" });
			process.env.PI_BUILD_URL = "https://build.test";
			const build = await fetchBuild(
				{ channel: "stable" },
				{
					fetchImpl: async input => {
						requests.push(String(input));
						return Response.json(
							answer({
								file: {
									name: "omp-android-arm64",
									platform: "android",
									arch: "arm64",
									kind: "binary",
									size: 3,
									sha256: sha("android"),
								},
								download: "https://r2.test/omp-android-arm64",
							}),
						);
					},
				},
			);

			expect(requests).toEqual(["https://build.test/api/products/omp/latest/android-arm64?channel=stable"]);
			expect(build.file.name).toBe("omp-android-arm64");
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
			Object.defineProperty(process, "arch", archDescriptor);
		}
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
		temp = await TempDir.create("@omp-build-download-");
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
