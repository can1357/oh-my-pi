import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { buildRemoteCommand } from "@oh-my-pi/pi-coding-agent/ssh/connection-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const target = { name: "host", host: "192.168.3.146" };
const command = "ls -la";

describe("buildRemoteCommand", () => {
	it.each(["linux", "win32"] as const)("sets noninteractive SSH options for %s", async platform => {
		const args = await buildRemoteCommand(target, command, { platform });
		expect(args[0]).toBe("-n");
		expect(args.slice(-2)).toEqual([target.host, command]);
		expect(args.includes("ControlMaster=auto")).toBe(platform === "linux");
		if (platform === "win32") {
			expect(args.some(arg => arg.startsWith("ControlPath="))).toBe(false);
			expect(args).not.toContain("ControlPersist=3600");
			expect(args).toContain("BatchMode=yes");
		}
	});

	it("passes no Control* options when the target opts out of multiplexing (#17532)", async () => {
		const args = await buildRemoteCommand({ ...target, multiplexing: false }, command, { platform: "linux" });
		expect(args.some(arg => arg.startsWith("Control"))).toBe(false);
		expect(args).toContain("BatchMode=yes");
		expect(args.slice(-2)).toEqual([target.host, command]);
	});

	it("enforces Unix permissions on Linux but not Windows", async () => {
		using dir = TempDir.createSync("@omp-ssh-key-");
		const keyPath = dir.join("id_ed25519");
		await Bun.write(keyPath, "dummy-key");
		await fs.chmod(keyPath, 0o666);
		const host = { ...target, keyPath };
		const args = await buildRemoteCommand(host, command, { platform: "win32" });
		expect(args.slice(args.indexOf("-i"), args.indexOf("-i") + 2)).toEqual(["-i", keyPath]);
		await expect(buildRemoteCommand(host, command, { platform: "linux" })).rejects.toThrow(
			"SSH key permissions must be 600 or stricter",
		);
	});

	it("still rejects missing and non-file identities on Windows", async () => {
		using dir = TempDir.createSync("@omp-ssh-key-");
		for (const [keyPath, error] of [
			[dir.join("missing"), "SSH key not found"],
			[dir.path(), "SSH key is not a file"],
		]) {
			await expect(buildRemoteCommand({ ...target, keyPath }, command, { platform: "win32" })).rejects.toThrow(
				error,
			);
		}
	});
});
