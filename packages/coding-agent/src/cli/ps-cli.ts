/**
 * CLI handler for `omp ps`: inspect and control the per-user omp daemon's units.
 *
 * On a TTY a bare `omp ps` opens the interactive monitor; `--plain`, `--json`,
 * and non-TTY outputs print the static listing. Listing never starts the daemon
 * (it reads the store when none runs); actions go through the shared client,
 * which starts the daemon so it can re-adopt detached units before acting.
 * `omp ps daemon stop|restart` controls the daemon process itself.
 */

import { truncateToWidth } from "../utils/text-width";
import {
	daemonHeader,
	formatCommand,
	type PsScopeReport,
	scopeHeader,
	TABLE_HEADER,
	TERMINAL_STATES,
	tableCells,
	unitLabel,
	unitName,
} from "./ps-model";
import { PsTop, PsTopModel } from "../ui/apps/ps-top";
import { runStandalone } from "../ui/apps/fullscreen";
import { type PsTopHost } from "../modes/view-model/apps/ps-top";
import { formatDuration, isPidAlive } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { daemonBuildId } from "../daemon/build";
import { closeDaemonClient, daemonClient, probeDaemon } from "../daemon/client";
import type { DaemonClient, DaemonSignal, DaemonWelcome, UnitSnapshot } from "../daemon/protocol";
import { isSharedBrowserUnit, restartSharedBrowser } from "../tools/browser/shared-daemon";
import { collectBoard, KILL_GRACE_MS, resolveUnit } from "./ps-data";

export type PsAction = "list" | "info" | "logs" | "stop" | "kill" | "restart" | "send" | "mode" | "daemon";

const SIGNALS: readonly DaemonSignal[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGKILL"];
const MODES = ["persist", "session", "detached"] as const;
const DAEMON_VERBS = ["stop", "restart"] as const;
/** How long `omp ps daemon` waits for an acknowledged shutdown to end the process; units stop one by one first. */
const DAEMON_EXIT_TIMEOUT_MS = 60_000;

export interface PsCommandArgs {
	action: PsAction;
	/** Unit id, key, or label; required for every action except `list`. */
	name?: string;
	/** send: input written to the unit's stdin; mode: `persist`, `session`, or `detached`. */
	value?: string;
	flags: {
		/** list: every scope (other projects and sessions) instead of the current project and global units. */
		all: boolean;
		json: boolean;
		plain: boolean;
		/** Target another project directory instead of the current one. */
		dir?: string;
		follow: boolean;
		head: boolean;
		lines?: number;
		grep?: string;
		/** stop: grace period in seconds before hard kill. */
		timeout?: number;
		/** send: signal delivered to the unit instead of (or after) stdin input. */
		signal?: string;
	};
}

/** Project-shared browsers restart through their profile claim so Chromium does not reopen the previous pages. */
async function restartUnit(client: DaemonClient, unit: UnitSnapshot): Promise<UnitSnapshot> {
	if (isSharedBrowserUnit(unit)) return restartSharedBrowser(unit);
	return (await client.request({ op: "restart", unit: unit.id })).unit;
}

/** Stop the listed generation; the daemon leaves a newer one running, which is reported rather than printed as stopped. */
async function stopUnit(client: DaemonClient, unit: UnitSnapshot, timeoutMs: number): Promise<UnitSnapshot> {
	const current = (await client.request({ op: "stop", unit: unit.id, timeoutMs, generation: unit.generation })).unit;
	if (current.generation !== unit.generation && !TERMINAL_STATES[current.state]) {
		throw new Error(`${unitName(unit)} was restarted since it was listed and was left running; list it again`);
	}
	return current;
}

/** Monitor host: listing over a non-spawning probe connection, actions over the shared client. */
function createPsTopHost(): PsTopHost {
	let probe: DaemonClient | undefined;
	let unwatch: (() => void) | undefined;
	let onChange: (() => void) | undefined;
	let closed = false;
	const stopWatching = (): void => {
		unwatch?.();
		unwatch = undefined;
	};
	const dropProbe = (): void => {
		stopWatching();
		probe?.close();
		probe = undefined;
	};
	const liveProbe = async (): Promise<DaemonClient | undefined> => {
		if (probe) return probe;
		const client = await probeDaemon();
		if (!client) return undefined;
		if (closed) {
			client.close();
			return undefined;
		}
		probe = client;
		if (onChange) unwatch = client.onUnit(onChange);
		return client;
	};
	return {
		async collectBoard(all, target) {
			const client = await liveProbe();
			try {
				return await collectBoard(client, all, target);
			} catch (error) {
				if (!client) throw error;
				// The daemon went away mid-query; show its stored units instead.
				dropProbe();
				return collectBoard(undefined, all, target);
			}
		},
		watch(sink) {
			onChange = sink;
			if (probe && !unwatch) unwatch = probe.onUnit(sink);
			return () => {
				onChange = undefined;
				stopWatching();
			};
		},
		async act(unit, verb) {
			const client = await daemonClient();
			if (verb === "restart") return restartUnit(client, unit);
			return stopUnit(client, unit, verb === "kill" ? KILL_GRACE_MS : 5_000);
		},
		async describe(unit) {
			return (await daemonClient()).request({ op: "describe", unit: unit.id });
		},
		async logs(unit, lines) {
			const client = await daemonClient();
			const result = await client.request({
				op: "logs",
				unit: unit.id,
				lines,
				head: false,
				follow: false,
				timeoutMs: 10_000,
			});
			return { text: result.text, terminalOutput: result.terminalOutput, state: result.unit.state };
		},
		close() {
			closed = true;
			dropProbe();
		},
	};
}

/** Run the board listing or a unit action. */
export async function runPsCommand(cmd: PsCommandArgs): Promise<void> {
	try {
		if (cmd.action === "list") {
			const { flags } = cmd;
			if (!flags.json && !flags.plain && process.stdout.isTTY === true && process.stdin.isTTY === true) {
				const host = createPsTopHost();
				await runStandalone({ title: "omp ps" }, screen => {
					const done = Promise.withResolvers<void>();
					const model = new PsTopModel(host, {
						all: flags.all,
						dir: flags.dir,
						rows: screen.rows,
						onQuit: () => done.resolve(),
					});
					model.run();
					return { view: () => PsTop({ model }), done: done.promise, dispose: () => model.dispose() };
				});
			} else {
				await runList(cmd);
			}
			return;
		}
		if (cmd.action === "daemon") {
			await runDaemonAction(cmd);
			return;
		}
		if (!cmd.name) {
			console.error(chalk.red(`${cmd.action} requires a unit name or id. Run \`omp ps\` to list units.`));
			process.exitCode = 1;
			return;
		}
		await runAction(cmd, cmd.name);
	} finally {
		await closeDaemonClient();
	}
}

/**
 * `omp ps daemon stop|restart`: shut the running daemon down over its protocol, never spawning or upgrading one;
 * `restart` then starts a daemon from this omp. Another omp client may start one first: the result names the daemon
 * that answered, which is then not this build when that client runs another one.
 */
async function runDaemonAction(cmd: PsCommandArgs): Promise<void> {
	try {
		const verb = DAEMON_VERBS.find(candidate => candidate === cmd.name);
		if (!verb) throw new Error(`daemon requires one of ${DAEMON_VERBS.join(", ")}`);
		const stopped = await stopDaemon();
		const started = verb === "restart" ? (await daemonClient()).welcome.daemon : undefined;
		if (cmd.flags.json) {
			console.log(JSON.stringify({ stopped: stopped ?? null, started: started ?? null }, null, 2));
			return;
		}
		console.log(
			stopped ? `Stopped the omp daemon (pid ${stopped.pid}, ${stopped.build})` : "No omp daemon was running",
		);
		if (started) {
			const foreign = started.build === daemonBuildId() ? "" : ", started by another omp client";
			console.log(`Started the omp daemon (pid ${started.pid}, ${started.build}${foreign})`);
		}
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		process.exitCode = 1;
	}
}

/** Shut down the daemon that answers, if any, and wait for its process to exit. */
async function stopDaemon(): Promise<DaemonWelcome["daemon"] | undefined> {
	const probe = await probeDaemon();
	if (!probe) return undefined;
	const { daemon } = probe.welcome;
	try {
		await probe.request({ op: "shutdown" });
	} finally {
		probe.close();
	}
	const deadline = Date.now() + DAEMON_EXIT_TIMEOUT_MS;
	while (isPidAlive(daemon.pid)) {
		if (Date.now() >= deadline) {
			throw new Error(
				`The omp daemon (pid ${daemon.pid}) accepted the shutdown but is still running after ${DAEMON_EXIT_TIMEOUT_MS / 1000}s`,
			);
		}
		await Bun.sleep(25);
	}
	return daemon;
}

async function runList(cmd: PsCommandArgs): Promise<void> {
	const probe = await probeDaemon();
	const board = await collectBoard(probe, cmd.flags.all, cmd.flags).finally(() => probe?.close());
	if (cmd.flags.json) {
		console.log(JSON.stringify(board, null, 2));
		return;
	}
	console.log(daemonHeader(board.daemon));
	if (board.reports.length === 0) console.log(chalk.dim("\nNo units."));
	for (const report of board.reports) {
		console.log(`\n${scopeHeader(report.scope)}`);
		printTable(report);
	}
	if (!cmd.flags.all) console.log(chalk.dim("\nUse --all to include other projects and sessions."));
}

function printTable(report: PsScopeReport): void {
	// Truncate to the terminal on a TTY; keep full lines when piped.
	const maxWidth = process.stdout.isTTY ? (process.stdout.columns ?? 120) : undefined;
	const cells = report.units.map(tableCells);
	const widths = TABLE_HEADER.map((title, column) =>
		Math.max(title.length, ...cells.map(row => Bun.stringWidth(row[column]))),
	);
	const render = (row: readonly string[]): string => {
		const line =
			`  ${row.map((cell, column) => cell + " ".repeat(Math.max(0, widths[column] - Bun.stringWidth(cell)))).join("  ")}`.trimEnd();
		return maxWidth === undefined ? line : truncateToWidth(line, maxWidth);
	};
	console.log(chalk.dim(render(TABLE_HEADER)));
	for (const [index, row] of cells.entries()) {
		const line = render(row);
		console.log(TERMINAL_STATES[report.units[index].state] ? chalk.dim(line) : line);
	}
}

async function runAction(cmd: PsCommandArgs, name: string): Promise<void> {
	try {
		const client = await daemonClient();
		const unit = await resolveUnit(client, name, cmd.flags);
		switch (cmd.action) {
			case "info": {
				const { unit: current, proc } = await client.request({ op: "describe", unit: unit.id });
				if (cmd.flags.json) {
					console.log(JSON.stringify({ ...current, proc }, null, 2));
					return;
				}
				const { policy, idleAt } = current;
				const field = (label: string, value: string | undefined): string | undefined =>
					value ? `  ${`${label}:`.padEnd(10)}${value}` : undefined;
				const lines = [
					unitLabel(current),
					field("id", current.id),
					field("scope", scopeHeader(current.scope)),
					field("command", formatCommand(proc) ?? current.command),
					field("cwd", proc?.cwd ?? current.cwd),
					field(
						"uptime",
						TERMINAL_STATES[current.state] ? undefined : formatDuration(Date.now() - current.startedAt),
					),
					field("exit", current.exitReason),
					field("restarts", `${current.restartCount} (policy: ${policy.restart})`),
					`  hold: ${policy.hold}  survive: ${policy.survive}  leases: ${current.leases}  pty: ${proc?.pty ?? false}  owner: ${current.owner ?? "-"}`,
					field(
						"idle",
						idleAt === undefined ? undefined : `stops in ${formatDuration(Math.max(0, idleAt - Date.now()))}`,
					),
				];
				console.log(lines.filter(line => line !== undefined).join("\n"));
				return;
			}
			case "logs":
				await runLogs(cmd, client, unit);
				return;
			case "stop":
			case "kill": {
				const timeoutMs = cmd.action === "kill" ? KILL_GRACE_MS : Math.round((cmd.flags.timeout ?? 5) * 1000);
				printUnitResult(cmd, cmd.action === "kill" ? "Killed" : "Stopped", await stopUnit(client, unit, timeoutMs));
				return;
			}
			case "restart":
				printUnitResult(cmd, "Restarted", await restartUnit(client, unit));
				return;
			case "send": {
				const signalName = cmd.flags.signal?.toUpperCase();
				const signal = SIGNALS.find(candidate => candidate === signalName);
				if (signalName !== undefined && signal === undefined)
					throw new Error(`Signal must be one of ${SIGNALS.join(", ")}`);
				if (cmd.value === undefined && signal === undefined)
					throw new Error("send requires input text or --signal");
				const result = await client.request({ op: "send", unit: unit.id, data: cmd.value, signal });
				printUnitResult(cmd, "Sent to", result.unit);
				return;
			}
			case "mode": {
				const mode = MODES.find(candidate => candidate === cmd.value);
				if (!mode) throw new Error(`mode requires one of ${MODES.join(", ")}`);
				printUnitResult(cmd, `Mode ${mode}:`, (await client.request({ op: "mode", unit: unit.id, mode })).unit);
				return;
			}
		}
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		process.exitCode = 1;
	}
}

function printUnitResult(cmd: PsCommandArgs, verb: string, unit: UnitSnapshot): void {
	console.log(cmd.flags.json ? JSON.stringify(unit, null, 2) : `${verb} ${unitLabel(unit)}`);
}

async function runLogs(cmd: PsCommandArgs, client: DaemonClient, unit: UnitSnapshot): Promise<void> {
	const { follow, grep } = cmd.flags;
	const lines = Math.max(1, Math.min(1_000, Math.floor(cmd.flags.lines ?? 100)));
	// Follow mode reads the full 1000-line window on every request so overlap
	// trimming sees a stable, sliding tail; the initial print is cut to `lines`.
	let result = await client.request({
		op: "logs",
		unit: unit.id,
		lines: follow ? 1_000 : lines,
		head: cmd.flags.head,
		grep,
		follow: false,
		timeoutMs: 30_000,
	});
	if (!follow) {
		const text = (result.terminalOutput || result.text).replace(/\n$/, "");
		if (text) console.log(text);
	} else {
		const initial = result.text.replace(/\n$/, "").split("\n").slice(-lines).join("\n");
		if (initial) process.stdout.write(`${initial}\n`);
		while (!TERMINAL_STATES[result.unit.state]) {
			const previous = result.text;
			result = await client.request({
				op: "logs",
				unit: unit.id,
				lines: 1_000,
				head: false,
				grep,
				follow: true,
				cursor: result.cursor,
				timeoutMs: 30_000,
			});
			// The daemon always returns the tail window (cursor is only a wait
			// watermark), so trim the part we already printed.
			const fresh = result.text.slice(overlapLength(previous, result.text));
			if (fresh) process.stdout.write(fresh.endsWith("\n") ? fresh : `${fresh}\n`);
		}
	}
	console.log(chalk.dim(`[${unit.key}: ${result.unit.state}]`));
}

/** Longest suffix of `previous` that is a prefix of `next` — the already-printed portion of a tail window. */
function overlapLength(previous: string, next: string): number {
	for (let k = Math.min(previous.length, next.length); k > 0; k--) {
		if (previous.endsWith(next.slice(0, k))) return k;
	}
	return 0;
}
