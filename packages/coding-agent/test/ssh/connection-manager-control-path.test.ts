import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { ptree, TempDir } from "@oh-my-pi/pi-utils";
import {
	buildRemoteCommand,
	closeConnection,
	ensureConnection,
	getControlPathTemplate,
} from "../../src/ssh/connection-manager";

let binDir: TempDir;
let fakeSsh: string;
let logPath: string;
let userMaster: string;

// Fake `ssh`: `-G` reports configured ControlPaths for `cfg-host` and
// `idle-host`. `cfg-host` already has a master; `idle-host` has none until
// the test simulates a user starting one. Remote probes run locally.
const FAKE_SSH = `#!/usr/bin/env bash
echo "$*" >> "__LOG__"
case " $* " in
	*" -G "*)
		case "\${!#}" in
			cfg-host) echo "controlpath /tmp/user-master.sock" ;;
			idle-host) echo "controlpath /tmp/idle-master.sock" ;;
			none-host) echo "controlpath none" ;;
		esac
		echo "batchmode no"
		exit 0 ;;
	*" -O check "*)
		case " $* " in
			*ControlPath=*) exit 255 ;;
			*" idle-host "*) if [ ! -f "__USER_MASTER__" ]; then exit 255; fi ;;
		esac
		echo "Master running" >&2
		exit 0 ;;
	*" -O exit "*|*" -O stop "*) if [ "\${!#}" = idle-host ]; then rm -f "__USER_MASTER__"; fi; exit 0 ;;
	*" -M "*)
		case " $* " in *" idle-host "*) exit 0 ;; esac
		echo "Permission denied (keyboard-interactive)." >&2; exit 255 ;;
esac
exec bash -c "\${!#}"
`;

async function callsFor(destination: string): Promise<string[]> {
	const log = await Bun.file(logPath).text();
	return log.split("\n").filter(call => ` ${call} `.includes(` ${destination} `));
}

beforeAll(async () => {
	binDir = TempDir.createSync("omp-ssh-control-path-");
	fakeSsh = binDir.join("ssh");
	logPath = binDir.join("calls.log");
	userMaster = binDir.join("user-master");
	await fs.writeFile(fakeSsh, FAKE_SSH.replace("__LOG__", logPath).replaceAll("__USER_MASTER__", userMaster), {
		mode: 0o755,
	});
	await Bun.write(logPath, "");
});

afterAll(async () => {
	await binDir.remove();
});

beforeEach(() => {
	const realExec = ptree.exec;
	vi.spyOn(ptree, "exec").mockImplementation((cmd, options) =>
		realExec(cmd[0] === "ssh" ? [fakeSsh, ...cmd.slice(1)] : cmd, options),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe.skipIf(process.platform === "win32")("ssh_config ControlPath (#15974)", () => {
	it.each(["cfg-host", "idle-host"])(
		"honors a user's configured socket without starting or stopping its master (%s)",
		async destination => {
			const host = { name: `omp-test-15974-${destination}`, host: destination };
			await ensureConnection(host);
			if (destination === "idle-host") await Bun.write(userMaster, "");
			const args = await buildRemoteCommand(host, "true");
			await closeConnection(host.name);

			const calls = await callsFor(destination);
			expect(calls.some(call => call.includes("-O check") && !call.includes("ControlPath="))).toBe(true);
			expect(calls.some(call => call.startsWith("-M ") || /-O (?:stop|exit)\b/.test(call))).toBe(false);
			expect(args.some(arg => arg.startsWith("ControlPath=") || arg.startsWith("ControlPersist="))).toBe(false);
			expect(args).toContain("BatchMode=yes");
		},
	);

	it("never starts, checks, or stops a master when multiplexing is off (#17532)", async () => {
		const host = { name: "omp-test-17532", host: "iso-host", multiplexing: false };
		await ensureConnection(host);
		const args = await buildRemoteCommand(host, "true");
		await closeConnection(host.name);

		const calls = await callsFor("iso-host");
		expect(calls.length).toBeGreaterThan(0);
		expect(calls.some(call => /^-[GOM] /.test(call) || call.includes("Control"))).toBe(false);
		expect(args.some(arg => arg.startsWith("Control"))).toBe(false);
	});

	it("keeps omp's socket when ssh_config sets no ControlPath or `none`", async () => {
		for (const name of ["plain-host", "none-host"]) {
			const args = await buildRemoteCommand({ name, host: name }, "true", { platform: "linux" });
			expect(args).toContain(`ControlPath=${getControlPathTemplate()}`);
			expect(args).toContain("ControlPersist=3600");
		}
	});
});
