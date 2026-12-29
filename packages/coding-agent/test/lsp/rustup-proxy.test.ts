// rustup's `rust-analyzer` proxy pins every Cargo the server runs to one toolchain, so the
// server is started from the binary behind it and each checkout keeps its own.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getOrCreateClient, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");

describe.skipIf(process.platform === "win32")("rust-analyzer behind a rustup proxy", () => {
	let dir: TempDir;
	let bin: string;
	let exported: string | undefined;

	const script = async (file: string, body: string) => {
		await Bun.write(file, `#!/bin/sh\n${body}\n`);
		await fs.chmod(file, 0o755);
	};

	beforeEach(async () => {
		exported = process.env.RUSTUP_TOOLCHAIN;
		delete process.env.RUSTUP_TOOLCHAIN;
		dir = await TempDir.create("omp-lsp-rustup-");
		bin = path.join(await fs.realpath(dir.path()), "bin");
		const server = path.join(dir.path(), "toolchain", "rust-analyzer");
		await script(server, `exec '${process.execPath}' run '${FIXTURE}'`);
		// As rustup does: `which` names the toolchain's binary, a proxy call pins its toolchain and runs it.
		await script(
			path.join(bin, "rustup"),
			`case "\${0##*/} $*" in
"rustup which rust-analyzer") [ ! -e no-toolchain ] && echo '${server}' ;;
*) RUSTUP_TOOLCHAIN="\${RUSTUP_TOOLCHAIN:-pinned-by-proxy}" exec '${server}' ;;
esac`,
		);
	});

	afterEach(async () => {
		await shutdownAll();
		if (exported === undefined) delete process.env.RUSTUP_TOOLCHAIN;
		else process.env.RUSTUP_TOOLCHAIN = exported;
		await dir.remove();
	});

	/** What the server started for `rust-analyzer` reports about itself. */
	async function serverState(): Promise<unknown> {
		const config: ServerConfig = {
			command: path.join(bin, "rust-analyzer"),
			fileTypes: [".rs"],
			rootMarkers: ["Cargo.toml"],
		};
		return sendRequest(await getOrCreateClient(config, dir.path()), "test/state", {});
	}

	test("does not pin the server to the toolchain of the directory it starts in", async () => {
		await fs.symlink("rustup", path.join(bin, "rust-analyzer"));
		expect(await serverState()).toMatchObject({ env: { RUSTUP_TOOLCHAIN: null } });
	});

	test("keeps a toolchain exported by the user", async () => {
		process.env.RUSTUP_TOOLCHAIN = "nightly";
		await fs.link(path.join(bin, "rustup"), path.join(bin, "rust-analyzer"));
		expect(await serverState()).toMatchObject({ env: { RUSTUP_TOOLCHAIN: "nightly" } });
	});

	test("starts the proxy when rustup names no binary", async () => {
		await fs.symlink("rustup", path.join(bin, "rust-analyzer"));
		await Bun.write(path.join(dir.path(), "no-toolchain"), "");
		expect(await serverState()).toMatchObject({ env: { RUSTUP_TOOLCHAIN: "pinned-by-proxy" } });
	});

	test("starts a rust-analyzer of its own that sits next to rustup", async () => {
		await script(
			path.join(bin, "rust-analyzer"),
			`RUSTUP_TOOLCHAIN=standalone exec '${process.execPath}' run '${FIXTURE}'`,
		);
		expect(await serverState()).toMatchObject({ env: { RUSTUP_TOOLCHAIN: "standalone" } });
	});
});
