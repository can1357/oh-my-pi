/**
 * The daemon's `coord` room unit in this process, reached as several omp
 * instances: {@link LocalCoordRoom.as} is the daemon one instance (pid) sees,
 * and every `attach` through it is a tunnel of that instance.
 */
import type { CoordDaemon } from "../../src/coord/link";
import { COORD_KIND, COORD_ROOM_KEY, COORD_VERSION } from "../../src/coord/protocol";
import type { ModuleContext, ModuleTunnel, ModuleUnit } from "../../src/daemon/module";
import { coordModule } from "../../src/daemon/modules/coord";
import { type DaemonTunnel, GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";

const SNAPSHOT = { id: "coord-room" } as UnitSnapshot;

export class LocalCoordRoom {
	/** Client ends, in attach order. */
	readonly tunnels: DaemonTunnel[] = [];
	#unit: ModuleUnit | undefined;
	/** `caps` value the daemon advertises for the module. */
	version: number | undefined = COORD_VERSION;

	async #open(): Promise<ModuleUnit> {
		this.#unit ??= await coordModule.open({} as ModuleContext, {
			unitId: SNAPSHOT.id,
			scope: GLOBAL_SCOPE,
			key: COORD_ROOM_KEY,
			params: undefined,
			client: { connectionId: "opener", pid: process.pid, build: "test" },
		});
		return this.#unit;
	}

	/** The daemon as the instance with `pid` reaches it. */
	as(pid: number): CoordDaemon {
		return {
			welcome: {
				v: 1,
				daemon: { pid: process.pid, build: "test", startedAt: 0 },
				caps: this.version === undefined ? {} : { [COORD_KIND]: this.version },
			},
			open: async () => {
				const created = this.#unit === undefined;
				await this.#open();
				return { unit: SNAPSHOT, lease: "lease", created };
			},
			release: async () => {},
			attach: async () => {
				const tunnel = this.#tunnel(await this.#open(), pid);
				this.tunnels.push(tunnel);
				return tunnel;
			},
			onReconnect: () => () => {},
		};
	}

	/** The daemon re-execs: the unit is rebuilt from its snapshot and every tunnel closes. */
	async reexec(): Promise<void> {
		const unit = this.#unit;
		if (!unit) return;
		const state = unit.snapshot?.();
		await unit.stop("re-exec");
		this.#unit = await coordModule.restore?.(
			{} as ModuleContext,
			{ unitId: SNAPSHOT.id, scope: GLOBAL_SCOPE, key: COORD_ROOM_KEY },
			state,
		);
	}

	async stop(): Promise<void> {
		const unit = this.#unit;
		this.#unit = undefined;
		await unit?.stop("test");
	}

	#tunnel(unit: ModuleUnit, pid: number): DaemonTunnel {
		const encoder = new TextEncoder();
		// Like a socket: bytes sent before the other end starts reading are buffered, and a
		// reply never arrives inside the send that caused it.
		const pipe = () => {
			let sink: ((chunk: Uint8Array) => void) | undefined;
			const early: Uint8Array[] = [];
			return {
				send(data: string | Uint8Array): boolean {
					const chunk = typeof data === "string" ? encoder.encode(data) : data;
					queueMicrotask(() => {
						if (!open) return;
						if (sink) sink(chunk);
						else early.push(chunk);
					});
					return true;
				},
				start(onData: (chunk: Uint8Array) => void): void {
					sink = onData;
					for (const chunk of early.splice(0)) onData(chunk);
				},
			};
		};
		const toUnit = pipe();
		const toClient = pipe();
		let unitClosed: (() => void) | undefined;
		let clientClosed: ((reason: string | null) => void) | undefined;
		let open = true;
		const close = (): void => {
			if (!open) return;
			open = false;
			unitClosed?.();
			clientClosed?.(null);
		};
		const unitEnd: ModuleTunnel = {
			client: { connectionId: `tunnel-${this.tunnels.length}`, pid, build: "test" },
			send: toClient.send,
			drained: () => Promise.resolve(),
			start(onData, onClose) {
				unitClosed = onClose;
				toUnit.start(onData);
			},
			close,
		};
		void unit.attach(unitEnd, undefined);
		return {
			unit: SNAPSHOT,
			send: toUnit.send,
			drained: () => Promise.resolve(),
			start(onData, onClose) {
				clientClosed = onClose;
				toClient.start(onData);
			},
			close,
			ref() {},
			unref() {},
		};
	}
}
