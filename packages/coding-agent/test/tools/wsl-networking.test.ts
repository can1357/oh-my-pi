import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const modulePath = path.join(import.meta.dir, "../../src/tools/browser/relay/wsl-networking.ts");

/** The mode is cached per process, so each case reads it in a process of its own, without WSL's variables. */
async function modeWithoutInteropVariables(wslinfo: string): Promise<string> {
	const env: Record<string, string | undefined> = { ...process.env };
	delete env.WSL_DISTRO_NAME;
	delete env.WSL_INTEROP;
	const script = `
		import { getWslNetworkingMode } from ${JSON.stringify(modulePath)};
		console.log(String(getWslNetworkingMode(${JSON.stringify(wslinfo)})));
	`;
	const proc = Bun.spawn([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "inherit" });
	const output = await new Response(proc.stdout).text();
	expect(await proc.exited).toBe(0);
	return output.trim();
}

describe.skipIf(process.platform === "win32")("WSL networking mode without interop variables", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wslinfo-"));
		await Bun.write(path.join(dir, "wslinfo"), "#!/bin/sh\necho mirrored\n");
		await fs.chmod(path.join(dir, "wslinfo"), 0o755);
	});

	afterAll(() => fs.rm(dir, { recursive: true, force: true }));

	it("reports the mode when the distro has wslinfo, so a service-started omp still looks for Windows Chrome", async () => {
		expect(await modeWithoutInteropVariables(path.join(dir, "wslinfo"))).toBe("mirrored");
	});

	it("reports nothing on a Linux system that is not WSL", async () => {
		expect(await modeWithoutInteropVariables(path.join(dir, "missing"))).toBe("undefined");
	});
});
