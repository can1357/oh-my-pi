import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { onDownloadActivity } from "../src/downloads/activity";
import { ensureLeanToolchain, type LeanToolchainRelease, leanToolchainRelease } from "../src/lean-toolchain";

const NAME = "lean-0.0.0-test";

let dir: string;
let server: Bun.Server<undefined>;
let requests = 0;
let archive: Uint8Array;

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function release(sha: string): LeanToolchainRelease {
	return { name: NAME, url: `http://127.0.0.1:${server.port}/${NAME}.tar.zst`, sha256: sha };
}

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "lean-toolchain-test-"));
	requests = 0;
	archive = await encodeArchive("tar.zst", [
		[`${NAME}/bin/lean`, "#!/bin/sh\n"],
		[`${NAME}/bin/lake`, "lake"],
		[`${NAME}/lib/lean/libleanshared.so`, "so"],
		[`${NAME}/lib/lean/libLake_shared.so`, "lake so"],
		[`${NAME}/lib/lean/Init.olean`, "init"],
		[`${NAME}/lib/lean/Init/Core.olean.server`, "core"],
		[`${NAME}/lib/lean/Init/Core.ilean`, "index"],
		[`${NAME}/lib/lean/Lean.olean`, "lean"],
		[`${NAME}/src/lean/Init.lean`, "source"],
	]);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			requests++;
			return new Response(archive);
		},
	});
});

afterEach(async () => {
	await server.stop(true);
	fs.rmSync(dir, { recursive: true, force: true });
});

function files(root: string): string[] {
	return (fs.readdirSync(root, { recursive: true }) as string[])
		.filter(entry => fs.statSync(path.join(root, entry)).isFile())
		.map(entry => entry.split(path.sep).join("/"))
		.sort();
}

describe("managed Lean toolchain", () => {
	it("installs only core Lean from a verified archive and reuses it afterwards", async () => {
		const root = path.join(dir, "cache");
		const installed = await ensureLeanToolchain({ root, release: release(sha256(archive)) });

		expect(installed).toBe(path.join(root, NAME));
		expect(files(installed)).toEqual([
			".omp-ready",
			"bin/lean",
			"lib/lean/Init.olean",
			"lib/lean/Init/Core.olean.server",
			"lib/lean/libleanshared.so",
		]);
		expect(fs.statSync(path.join(installed, "bin/lean")).mode & 0o777).toBe(0o555);
		expect(await ensureLeanToolchain({ root, release: release(sha256(archive)) })).toBe(installed);
		expect(requests).toBe(1);
	});

	it("rejects a download whose checksum does not match and leaves nothing installed", async () => {
		const root = path.join(dir, "cache");
		await expect(ensureLeanToolchain({ root, release: release("0".repeat(64)) })).rejects.toThrow(
			/checksum mismatch/,
		);
		expect(fs.readdirSync(root).filter(entry => !entry.endsWith(".lock"))).toEqual([]);
	});

	it("installs once when first uses race", async () => {
		const root = path.join(dir, "cache");
		const sha = sha256(archive);
		const [a, b] = await Promise.all([
			ensureLeanToolchain({ root, release: release(sha) }),
			ensureLeanToolchain({ root, release: release(sha) }),
		]);
		expect(a).toBe(b);
		expect(requests).toBe(1);
		expect(fs.readFileSync(path.join(a, "lib/lean/Init.olean"), "utf8")).toBe("init");
	});

	it.each(["verifying checksum", "extracting"])(
		"stops a cancelled install while %s, publishes nothing and frees the lock",
		async phase => {
			const root = path.join(dir, "cache");
			const sha = sha256(archive);
			const controller = new AbortController();
			const reason = new Error("cancelled");
			const unsubscribe = onDownloadActivity(activity => {
				if (activity.detail === phase) controller.abort(reason);
			});
			try {
				await expect(ensureLeanToolchain({ root, release: release(sha), signal: controller.signal })).rejects.toBe(
					reason,
				);
			} finally {
				unsubscribe();
			}
			expect(fs.readdirSync(root).filter(entry => !entry.endsWith(".lock"))).toEqual([]);
			expect(await ensureLeanToolchain({ root, release: release(sha) })).toBe(path.join(root, NAME));
		},
	);

	it.each([
		["linux", "x64", "linux"],
		["linux", "arm64", "linux_aarch64"],
		["darwin", "x64", "darwin"],
		["darwin", "arm64", "darwin_aarch64"],
	] as const)("pins an official release for %s/%s", (platform, arch, asset) => {
		const pinned = leanToolchainRelease(platform, arch);
		expect(pinned?.url).toMatch(
			new RegExp(
				`^https://github\\.com/leanprover/lean4/releases/download/v[\\d.]+/lean-[\\d.]+-${asset}\\.tar\\.zst$`,
			),
		);
		expect(pinned?.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("has no local release for hosts without a sandbox", () => {
		expect(leanToolchainRelease("win32", "x64")).toBeUndefined();
	});
});
