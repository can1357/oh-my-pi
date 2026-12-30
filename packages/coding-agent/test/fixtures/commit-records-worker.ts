/**
 * Subagent worker for the commit record tests: the services of the real entry, plus a probe that does what the
 * tools of a subagent's session do on this thread.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import type { ModelRegistry } from "../../src/config/model-registry";
import { CommitWatch } from "../../src/commit/selective/commit-records";
import { ChangeJournal } from "../../src/commit/selective/journal";
import type { CustomTool, CustomToolContext } from "../../src/extensibility/custom-tools/types";
import { SessionManager } from "../../src/session/session-manager";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { installWorkerLogPort } from "../../src/thread/worker-log";

/** Worker-side operations the test drives; `dir` is the journal's directory. */
export interface CommitRecordsProbe {
	/** Write `file` and journal it. */
	write(dir: string, file: string): Promise<void>;
	/** Run the shell `command` in `cwd` as a foreground run. */
	run(dir: string, cwd: string, command: string): Promise<void>;
	/** Call a tool defined on main as the model does. */
	call(tool: CustomTool): Promise<void>;
	/** Call a tool defined on main from a cell in `cwd`, which moves to the background before the call if `background`. */
	callFromCell(dir: string, cwd: string, tool: CustomTool, background: boolean): Promise<void>;
}

function isTestGlobals(value: unknown): value is { ready(probe: CommitRecordsProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

function toolContext(programmatic?: boolean): CustomToolContext {
	return {
		sessionManager: SessionManager.inMemory("/tmp/worker-cwd"),
		modelRegistry: {} as unknown as ModelRegistry,
		model: undefined,
		isIdle: () => false,
		hasQueuedMessages: () => false,
		abort: () => {},
		programmatic,
	};
}

const probe: CommitRecordsProbe = {
	write: async (dir, file) => {
		const journal = ChangeJournal.at(dir);
		await Bun.write(file, "mine\n");
		journal.recordChange({ agent: "Sub", tool: "write", path: file, before: null, after: "mine\n" });
		CommitWatch.at(journal).wrote(file);
		await journal.flush();
	},
	run: async (dir, cwd, command) => {
		const journal = ChangeJournal.at(dir);
		const end = CommitWatch.at(journal).run(cwd);
		await Bun.$`sh -c ${command}`.cwd(cwd).quiet();
		end();
		await journal.flush();
	},
	call: async tool => {
		await tool.execute("call", {}, undefined, toolContext());
	},
	callFromCell: async (dir, cwd, tool, background) => {
		const journal = ChangeJournal.at(dir);
		const end = CommitWatch.at(journal).run(cwd);
		if (background) end();
		await tool.execute("call", {}, undefined, toolContext(true));
		end();
		await journal.flush();
	},
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");
installWorkerLogPort(port);

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "commit-records-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	for (const service of THREAD_SERVICES) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of THREAD_SERVICES) await service.boot?.(globals[service.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("commit records fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
