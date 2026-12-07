import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { procmgr, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import {
	DAEMON_DIR_ENV,
	type DaemonClient,
	type DaemonOp,
	type OpenRequest,
} from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { cfgLaunchPersist } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

// Services start from the configured shell; Windows has no `/bin/sh`, so use the product's Git Bash discovery there.
const SERVICE_SHELL = process.platform === "win32" ? procmgr.resolveWindowsShell() : "/bin/sh";

it("tells the model whether named services outlive the session, following launch.persist", () => {
	const settings = Settings.isolated({ "launch.enabled": true });
	const tool = new BashTool({
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		settings,
	} as unknown as ToolSession);

	// Interactive default: a session service lives on the starting omp process's lease.
	const sessionScoped = tool.description;
	expect(sessionScoped).toContain("Services stop when this omp process exits");
	expect(sessionScoped).toContain("Pass `persist: true` ONLY for a server the user needs after that.");

	// Print, RPC and ACP hosts turn it on: services run until stopped.
	cfgLaunchPersist.override(settings, true);
	const persistent = tool.description;
	expect(persistent).toContain("Services keep running after this session ends, until stopped.");
	expect(persistent).not.toContain("persist: true");
});

/**
 * Runs `body` with a bash tool in a scratch project whose session has `launch.persist` set to `launchPersist`,
 * against a daemon stub that records every `open` request and answers with a unit holding the requested policy,
 * as the daemon does. The files a service start writes beside the daemon go to a scratch directory.
 */
async function withServiceBash(
	body: (bash: BashTool, opens: OpenRequest[], cwd: string) => Promise<void>,
	launchPersist = false,
) {
	const tmp = TempDir.createSync("@omp-bash-service-lifetime-");
	const cwd = tmp.path();
	const previousDaemonDir = process.env[DAEMON_DIR_ENV];
	process.env[DAEMON_DIR_ENV] = path.join(cwd, ".daemon");
	const opens: OpenRequest[] = [];
	let opened: UnitSnapshot | undefined;
	const client = {
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onReconnect: () => () => {},
		close() {},
		request: async (operation: DaemonOp) => {
			if (operation.op === "open") {
				opens.push(operation);
				opened = {
					id: `${operation.key}-id`,
					kind: operation.kind,
					scope: operation.scope,
					key: operation.key,
					label: operation.key,
					generation: `${operation.key}-gen-1`,
					state: "running",
					pids: [4242],
					createdAt: 1,
					startedAt: 1,
					restartCount: 0,
					outputBytes: 0,
					owner: operation.owner,
					leases: operation.lease === false ? 0 : 1,
					policy: {
						hold: "leases",
						idleMs: 0,
						onIdle: "stop",
						restart: "no",
						survive: "exec",
						...operation.policy,
					},
					supervised: true,
				};
				return { unit: opened, lease: operation.lease === false ? undefined : "lease-1", created: true };
			}
			if (operation.op === "logs") return { text: "", terminalOutput: "", cursor: 0, unit: opened };
			throw new Error(`Unexpected daemon op ${operation.op}`);
		},
	} as unknown as DaemonClient;
	const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
	const bash = new BashTool({
		cwd,
		hasUI: false,
		getSessionId: () => cwd,
		getSessionFile: () => null,
		settings: Settings.isolated({
			"launch.enabled": true,
			"launch.persist": launchPersist,
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			"worktree.clone": false,
			shellPath: SERVICE_SHELL,
		}),
	} as unknown as ToolSession);
	try {
		await body(bash, opens, cwd);
	} finally {
		spy.mockRestore();
		releaseShellSessions(cwd);
		if (previousDaemonDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = previousDaemonDir;
		await tmp.remove();
	}
}

it.each([
	{ launchPersist: false, persist: true, hold: "persist", lease: false },
	{ launchPersist: false, persist: undefined, hold: "leases", lease: true },
	// Print, RPC and ACP hosts hold every service until stopped; an explicit `false` does not hand one to this process's lease.
	{ launchPersist: true, persist: false, hold: "persist", lease: false },
])(
	"holds a service started with persist: $persist by $hold while launch.persist is $launchPersist",
	async ({ launchPersist, persist, hold, lease }) => {
		await withServiceBash(async (bash, opens) => {
			const result = await bash.execute("start-web", { command: "sleep 600", name: "web", persist });
			expect(result.details?.service?.name).toBe("web");
			// A persistent service holds no lease of this process, so this omp process exiting leaves it running.
			expect(opens.map(request => ({ hold: request.policy?.hold, lease: request.lease }))).toEqual([
				{ hold, lease },
			]);
		}, launchPersist);
	},
);

it("refuses persist: true without a service name before running anything, and runs a command with persist: false", async () => {
	await withServiceBash(async (bash, opens, cwd) => {
		const marker = path.join(cwd, "ran");
		const refused = bash.execute("persist-without-name", { command: `touch '${marker}'`, persist: true });
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow("needs `name`");
		expect(await Bun.file(marker).exists()).toBe(false);
		expect(opens).toEqual([]);

		// Tool-call layers that materialize every optional field spell an unset flag `false`: still a plain command.
		const plain = await bash.execute("persist-false", { command: "printf 'PLAIN\\n'", persist: false });
		expect(plain.details?.service).toBeUndefined();
		expect(plain.content.map(part => (part.type === "text" ? part.text : "")).join("")).toContain("PLAIN");
		expect(opens).toEqual([]);
	});
});
