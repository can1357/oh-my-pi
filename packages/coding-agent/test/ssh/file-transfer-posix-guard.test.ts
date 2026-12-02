import { afterEach, describe, expect, it, vi } from "bun:test";
import type { SSHConnectionTarget } from "../../src/ssh/connection-manager";
import * as connectionManager from "../../src/ssh/connection-manager";
import { listRemoteDir, readRemoteFile, statRemotePath, writeRemoteFile } from "../../src/ssh/file-transfer";

describe("ssh file-transfer POSIX guard", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const target: SSHConnectionTarget = { name: "remote", host: "remote" };
	const read = () => readRemoteFile(target, "/tmp/x", { maxBytes: 1024 });
	const write = () => writeRemoteFile(target, "/tmp/x", new Uint8Array([1]), {});
	const hostInfo = (fields: { os: "windows" | "linux"; shell: "unknown" | "powershell"; transferShell?: "bash" }) => {
		vi.spyOn(connectionManager, "ensureConnection").mockResolvedValue(undefined);
		vi.spyOn(connectionManager, "ensureHostInfo").mockResolvedValue({ version: 4, compatEnabled: false, ...fields });
	};

	it.each([
		[{ os: "windows", shell: "powershell" }, /Windows host.*use `bash` with a remote SSH command/],
		[{ os: "linux", shell: "unknown" }, /no verified POSIX shell.*use `bash` with a remote SSH command/],
	] as const)("rejects an unsupported remote before dispatch (%j)", async (fields, error) => {
		hostInfo(fields);
		const build = vi
			.spyOn(connectionManager, "buildRemoteCommand")
			.mockRejectedValue(new Error("unexpected dispatch"));
		await expect(read()).rejects.toThrow(error);
		await expect(write()).rejects.toThrow(error);
		expect(build).not.toHaveBeenCalled();
	});

	it("dispatches transfer commands through the verified transferShell, not the login shell", async () => {
		hostInfo({ os: "linux", shell: "unknown", transferShell: "bash" });
		const buildSpy = vi
			.spyOn(connectionManager, "buildRemoteCommand")
			.mockRejectedValue(new Error("stop-before-spawn"));
		for (const pending of [
			read,
			write,
			() => statRemotePath(target, "/tmp/x"),
			() => listRemoteDir(target, "/tmp"),
		]) {
			await expect(pending()).rejects.toThrow(/stop-before-spawn/);
		}

		// Each dispatch must start with `bash -c '…'` and embed the original
		// POSIX snippet inside the quoted command. Read also drops `-n`
		// (allowStdin: true) because cat-staging needs stdin streaming.
		const dispatches = buildSpy.mock.calls.map(call => call[1] as string);
		expect(dispatches[0]).toMatch(/^bash -c '.*head -c 1025/);
		expect(dispatches[1]).toMatch(/^bash -c '.*cat > /);
		expect(buildSpy.mock.calls[1]?.[2]).toMatchObject({ allowStdin: true });
		expect(dispatches[2]).toMatch(/^bash -c '.*if \[ -d /);
		// The listing script reaches the verified shell over stdin, never through the login shell's parser.
		expect(dispatches[3]).toBe("bash -s");
		expect(buildSpy.mock.calls[3]?.[2]).toMatchObject({ allowStdin: true });
	});
});
