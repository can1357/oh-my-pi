import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getRemoteHostDir } from "@oh-my-pi/pi-utils";
import {
	buildRemoteCommand,
	extractProbePayload,
	findProbeMarker,
	getHostInfo,
	HOST_PROBE_MARKER,
	osFromUname,
	parseHostInfo,
	type SSHConnectionTarget,
	type SSHHostShell,
	TRANSFER_PROBE_MARKER,
} from "../../src/ssh/connection-manager";
import { buildSshTarget, sanitizeHostName } from "../../src/ssh/utils";

const TARGET: SSHConnectionTarget = { name: "h", host: "h" };

describe("buildRemoteCommand stdin handling", () => {
	it("omits -n when allowStdin is set so the remote command reads piped stdin", async () => {
		const args = await buildRemoteCommand(TARGET, "cat", { allowStdin: true });
		expect(args).not.toContain("-n");
	});
});

describe("buildSshTarget argument-injection guard", () => {
	it.each([
		[undefined, "-host"],
		["-user", "host"],
	])("rejects option-like destinations (%s, %s)", (user, host) => {
		expect(() => buildSshTarget(user, host)).toThrow(/must not begin with/);
	});

	it("includes the username only when supplied", () => {
		expect(buildSshTarget("user", "host")).toBe("user@host");
		expect(buildSshTarget(undefined, "host")).toBe("host");
	});

	it("rejects a dash-leading host through the real buildRemoteCommand path", async () => {
		await expect(buildRemoteCommand({ name: "x", host: "-oProxyCommand=x" }, "cat")).rejects.toThrow(
			/must not begin with/,
		);
	});
});

describe("ssh host shell classification", () => {
	it("treats fish/csh/tcsh as non-POSIX (unknown) and keeps real sh-family as sh", async () => {
		// parseHostInfo re-runs parseShell on the stored shell field, so getHostInfo
		// exercises the classifier through a public seam. The ensurePosixRemote
		// whitelist then refuses anything that isn't sh/bash/zsh.
		const cases: Array<[string, SSHHostShell]> = [
			["/usr/bin/fish", "unknown"],
			["/bin/csh", "unknown"],
			["/bin/tcsh", "unknown"],
			["/bin/dash", "sh"],
			["/bin/sh", "sh"],
			["/usr/bin/bash", "bash"],
			["/usr/bin/zsh", "zsh"],
		];
		for (const [shellValue, expected] of cases) {
			const name = `omp-shellclf-${crypto.randomUUID()}`;
			const file = path.join(getRemoteHostDir(), `${sanitizeHostName(name)}.json`);
			await Bun.write(file, JSON.stringify({ version: 3, os: "linux", shell: shellValue, compatEnabled: false }));
			try {
				const info = await getHostInfo(name);
				expect(info?.shell).toBe(expected);
			} finally {
				await fs.promises.rm(file, { force: true });
			}
		}
	});
});

describe("SSH probe recovery", () => {
	it.each([
		[
			`Last login: earlier\nWelcome\n${HOST_PROBE_MARKER}linux-gnu|/bin/bash|5.2.21`,
			"",
			"linux-gnu|/bin/bash|5.2.21",
		],
		["", `noise\n${HOST_PROBE_MARKER}darwin|/bin/zsh|\n`, "darwin|/bin/zsh|"],
		["login banner\n", "stderr noise\n", null],
	])("extracts a host payload past login banners (#3719), stdout %s", (stdout, stderr, payload) => {
		expect(extractProbePayload(stdout, stderr)).toBe(payload);
	});

	it.each([
		[`${TRANSFER_PROBE_MARKER}Linux\n`, "", "Linux\n"],
		["", `dotfile noise\n${TRANSFER_PROBE_MARKER}Darwin\n`, "Darwin\n"],
		[`${TRANSFER_PROBE_MARKER}Linux`, `${TRANSFER_PROBE_MARKER}stale`, "Linux"],
		["noise", "more noise", null],
	])("prefers a transfer marker in stdout but can recover from stderr (#3722), stdout %s", (stdout, stderr, tail) => {
		expect(findProbeMarker(stdout, stderr, TRANSFER_PROBE_MARKER)).toBe(tail);
	});

	it.each([
		["Linux", "linux"],
		["GNU/Linux", "linux"],
		["Darwin", "macos"],
		["MINGW64_NT-10.0", "windows"],
		["MSYS_NT-10.0", "windows"],
		["CYGWIN_NT-10.0", "windows"],
		["SunOS", undefined],
		["", undefined],
	] as const)("classifies the OS reported by a verified transfer shell: %s", (uname, os) => {
		expect(osFromUname(uname)).toBe(os);
	});

	it.each([
		[4, "bash", "bash"],
		[4, "fish", undefined],
		[3, undefined, undefined],
	] as const)(
		"recovers only verified POSIX shells from cached host info (v%i, %s)",
		(version, transferShell, expected) => {
			const info = { version, os: "linux", shell: "unknown", compatEnabled: false };
			const parsed = parseHostInfo(transferShell ? { ...info, transferShell } : info);
			expect(parsed?.transferShell).toBe(expected);
		},
	);
});
