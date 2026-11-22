import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { TextContent } from "@oh-my-pi/pi-ai";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import { executeBash, heldShellProcesses } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as sessionProcessesModule from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { BASH_SESSION_ENV, bashSessionTag } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { cfgBashReapBackground } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgLaunchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { listProcessesWithEnvPrefix, processInfo } from "@oh-my-pi/pi-natives";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Polls real OS process state (a kill or spawn has no event to await), bounded at ~3s. */
async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (await check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(process.platform === "win32")("AgentSession leftover background processes", () => {
	const harness = useSessionHarness();
	let sessionManager: SessionManager;
	/** Leftover pids a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];
	beforeAll(async () => {
		const scripts = {
			"sleeper.ts": "await Bun.sleep(300_000);\n",
			"parent.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "sub-child"], { stdio: ["ignore", "ignore", "ignore"] });\nawait Bun.sleep(300_000);\n',
			// As `ovnfs start` does: setsid the daemon and exit. The daemon keeps the inherited tag.
			"daemonize.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "daemon"], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).unref();\n',
			// service (tagged) -> untagged wrapper (its env stripped, as macOS hides Apple-signed
			// binaries) -> tagged leaf the env scan sees but the tagged chain misses.
			"service-tree.ts":
				"const env: Record<string, string | undefined> = { ...process.env };\n" +
				"const sid = env.OMP_BASH_SESSION;\n" +
				"delete env.OMP_BASH_SESSION;\n" +
				`Bun.spawn(["sh", "-c", \`OMP_BASH_SESSION='\${sid}' '${process.execPath}' \${import.meta.dir}/sleeper.ts svc-leaf >/dev/null 2>&1\`], { env, stdio: ["ignore", "ignore", "ignore"] });\n` +
				"await Bun.sleep(300_000);\n",
		};
		for (const [name, body] of Object.entries(scripts)) await Bun.write(path.join(harness.cwd, name), body);
	});

	/**
	 * A main session whose agent never continues; `withServices` gives it the tool session service lookups use,
	 * `extensionRunner` its extension hooks.
	 */
	function createSession(
		options: { agentKind?: "sub"; withServices?: boolean; extensionRunner?: ExtensionRunner } = {},
	) {
		const toolSession = options.withServices
			? ({ cwd: harness.cwd, getSessionId: () => sessionManager.getSessionId() } as ToolSession)
			: undefined;
		const created = harness.create({
			settings: { "todo.enabled": false },
			config: {
				agentKind: options.agentKind,
				evalToolSession: toolSession,
				extensionRunner: options.extensionRunner,
			},
		});
		sessionManager = created.sessionManager;
		vi.spyOn(created.agent, "continue").mockResolvedValue();
		return created.session;
	}

	/** Runs `script` as a bash tool call of the session would: on its shell, tagged with its id. */
	async function runTagged(script: string): Promise<void> {
		const sessionId = sessionManager.getSessionId();
		const result = await executeBash(script, {
			cwd: harness.cwd,
			sessionKey: sessionId,
			env: { [BASH_SESSION_ENV]: bashSessionTag(sessionId) },
			timeout: 10_000,
		});
		expect(result.exitCode).toBe(0);
	}

	/** What the tracker sees: env-tagged processes plus the externals the session's shells hold. */
	async function sessionProcesses() {
		const sessionId = sessionManager.getSessionId();
		const held = (await heldShellProcesses(sessionId)).map(proc => proc.pid);
		const tag = bashSessionTag(sessionId);
		const tagged = listProcessesWithEnvPrefix(BASH_SESSION_ENV, tag).filter(proc => proc.envValue === tag);
		return [...tagged, ...processInfo(held)];
	}

	/** Waits for the session process whose command ends with `suffix`; it is killed after the test. */
	async function pidOf(suffix: string): Promise<number> {
		let pid = 0;
		await waitFor(async () => {
			pid = (await sessionProcesses()).find(proc => proc.command.endsWith(suffix))?.pid ?? 0;
			return pid > 0;
		}, suffix);
		spawned.push(pid);
		return pid;
	}

	/**
	 * Leftovers of every shape. macOS hides the env of Apple-signed binaries, so env-tag cases run bun
	 * children; `/bin/sleep &` on the session's own shell is found through the shell's held pids instead.
	 */
	async function spawnLeftovers() {
		const bun = `'${process.execPath}'`;
		// Orphaned by its `sh` at once: reparented to init/launchd.
		await runTagged(`sh -c "${bun} sleeper.ts plain >/dev/null 2>&1 &"`);
		// The `(cd X && server &)` subshell form, with a descendant of its own.
		await runTagged(`(cd '${harness.cwd}' && ${bun} parent.ts sub >/dev/null 2>&1 &)`);
		await runTagged(`sh -c "nohup ${bun} sleeper.ts nohup >/dev/null 2>&1 &"`);
		await runTagged("/bin/sleep 304 >/dev/null 2>&1 &");
		// The shell's own `nohup` (case B) leaves SIGHUP unmasked: the shell's held pids say it.
		await runTagged("nohup /bin/sleep 305 >/dev/null 2>&1 &");
		return {
			plain: await pidOf("sleeper.ts plain"),
			sub: await pidOf("parent.ts sub"),
			subChild: await pidOf("sub-child"),
			nohup: await pidOf("sleeper.ts nohup"),
			held: await pidOf("/bin/sleep 304"),
			heldNohup: await pidOf("/bin/sleep 305"),
		};
	}

	/** Ends a text-only turn, settles, and returns the leftover reminders persisted so far. */
	async function stopTurn(session: AgentSession): Promise<string[]> {
		const msg = assistantMessage("done");
		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [msg] });
		await session.waitForIdle();
		return sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "developer") return [];
			const content = Array.isArray(entry.message.content) ? (entry.message.content as TextContent[]) : [];
			return content.flatMap(item =>
				item.type === "text" && item.text.includes("Your bash calls left") ? [item.text] : [],
			);
		});
	}

	afterEach(async () => {
		// Also whatever still carries the tag: a disposed session's shells stop listing what they held.
		for (const pid of [...spawned.splice(0), ...(await sessionProcesses()).map(proc => proc.pid)]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});

	it("reminds the main agent once per leftover root, then kills `&` leftovers at session end, sparing nohup", async () => {
		const session = createSession();
		const { plain, sub, subChild, nohup, held, heldNohup } = await spawnLeftovers();

		const [first, ...rest] = await stopTurn(session);
		expect(rest).toEqual([]);
		for (const pid of [plain, sub, held]) expect(first).toContain(`pid ${pid} (&,`);
		for (const pid of [nohup, heldNohup]) expect(first).toContain(`pid ${pid} (nohup,`);
		// A root's descendants belong to it.
		expect(first).not.toContain(`pid ${subChild} `);
		expect(first).toContain("o2ctl services add <name> <pid>");
		expect(first).toContain("killed when this session ends");
		expect(first).toMatch(/NEVER adopt or kill\b.*self-managed daemon/);
		expect(first).toMatch(/`nohup`.*survive session cleanup/);
		expect(await stopTurn(session)).toHaveLength(1);

		await session.dispose();
		await waitFor(() => !alive(plain) && !alive(sub) && !alive(subChild) && !alive(held), "the `&` leftovers to die");
		expect([alive(nohup), alive(heldNohup)]).toEqual([true, true]);
	});

	it("reaps and reminds nothing with bash.reapBackground forced off, as non-interactive runs do", async () => {
		const session = createSession();
		cfgBashReapBackground.override(session.settings, false);
		const { plain, sub, subChild } = await spawnLeftovers();

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect([alive(plain), alive(sub), alive(subChild)]).toEqual([true, true, true]);
	});

	it("does not suggest adopting leftovers as services when service launch is disabled", async () => {
		const session = createSession();
		cfgLaunchEnabled.override(session.settings, false);
		const { plain } = await spawnLeftovers();

		const [reminder] = await stopTurn(session);
		expect(reminder).toContain(`pid ${plain} (&,`);
		expect(reminder).not.toContain("o2ctl services add");
		expect(reminder).toContain("stop them if no longer needed");
		await session.dispose();
	});

	it("leaves service processes out of the reminder and the session-end kill", async () => {
		const session = createSession({ withServices: true });
		const { plain, sub, subChild } = await spawnLeftovers();
		vi.spyOn(services, "listServices").mockResolvedValue([{ pids: [sub] } as UnitSnapshot]);

		const [reminder] = await stopTurn(session);
		expect(reminder).not.toContain(`pid ${sub} `);
		expect(reminder).toContain(`pid ${plain} `);

		await session.dispose();
		await waitFor(() => !alive(plain), "the unregistered leftover to die");
		expect([alive(sub), alive(subChild)]).toEqual([true, true]);
	});

	it("leaves a tagged leaf under an untagged intermediate of a service alone", async () => {
		const session = createSession({ withServices: true });
		await runTagged(`'${process.execPath}' service-tree.ts >/dev/null 2>&1 &`);
		const service = await pidOf("service-tree.ts");
		const leaf = await pidOf("sleeper.ts svc-leaf");
		const wrapper = processInfo([leaf])[0]?.ppid ?? 0;
		spawned.push(wrapper);
		expect(wrapper).not.toBe(service);
		vi.spyOn(services, "listServices").mockResolvedValue([{ pids: [service] } as UnitSnapshot]);

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(leaf)).toBe(true);
	});

	it("leaves a daemon that detached itself out of the reminder and the session-end kill", async () => {
		const session = createSession();
		await runTagged(`'${process.execPath}' daemonize.ts`);
		const daemon = await pidOf("sleeper.ts daemon");

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(daemon)).toBe(true);
	});

	it("does not remind subagents", async () => {
		const session = createSession({ agentKind: "sub" });
		await spawnLeftovers();
		expect(await stopTurn(session)).toEqual([]);
	});

	it("still runs session_stop hooks when listing the leftovers throws", async () => {
		// As a native addon built before `listProcessesWithEnvPrefix` existed does.
		vi.spyOn(sessionProcessesModule, "listLeftoverProcesses").mockImplementation(() => {
			throw new TypeError("listProcessesWithEnvPrefix is not a function");
		});
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			emitSessionStop: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		const session = createSession({ extensionRunner });

		expect(await stopTurn(session)).toEqual([]);
		expect(extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		await session.dispose();
	});
});
