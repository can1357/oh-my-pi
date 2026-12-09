/**
 * Reverse TCP tunnel carried over one guest process's stdio.
 *
 * Vibemon sandboxes cannot open connections to the runner's host (private and
 * CGNAT ranges are always denied), so the host's loopback services (the auth
 * gateway, the provider forwarder) are reached the other way round: `vmon.ts`
 * uploads this file and runs it with the guest's omp binary as Bun
 * (`BUN_BE_BUN=1`), passing the number of host targets. It listens on one
 * guest loopback port per target; every accepted connection is relayed as
 * frames to the host, which dials that target and relays the replies back on
 * stdin.
 *
 * Frames are newline-delimited JSON:
 * - guest → host: `ready {ports}` (indexed by target), `open {id, target}`,
 *   `data {id, d}`, `end {id}`
 * - host → guest: `data {id, d}`, `end {id}`
 *
 * `d` is base64. When run as a script, this file must stay self-contained:
 * the guest has only this file and the omp binary.
 */
import type { Socket } from "bun";

/** One tunnel frame. */
export type RelayFrame =
	| { t: "ready"; ports: number[] }
	| { t: "open"; id: number; target: number }
	| { t: "data"; id: number; d: string }
	| { t: "end"; id: number };

/** Splits a text stream into lines, calling `onLine` for each non-empty line. */
export function splitLines(onLine: (line: string) => void): (text: string) => void {
	let buffer = "";
	return text => {
		buffer += text;
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line.length > 0) onLine(line);
			newline = buffer.indexOf("\n");
		}
	};
}

/** One relayed TCP connection: buffers writes until the socket exists and drains. */
export class RelayConnection {
	readonly id: number;
	#socket: Socket<RelayConnection> | null = null;
	#pending: Uint8Array[] = [];
	#ending = false;

	constructor(id: number) {
		this.id = id;
	}

	attach(socket: Socket<RelayConnection>): void {
		this.#socket = socket;
		this.flush();
	}

	push(chunk: Uint8Array): void {
		this.#pending.push(chunk);
		this.flush();
	}

	/** Close the socket once every buffered byte is written. */
	end(): void {
		this.#ending = true;
		this.flush();
	}

	flush(): void {
		const socket = this.#socket;
		if (!socket) return;
		while (this.#pending.length > 0) {
			const chunk = this.#pending[0];
			const written = socket.write(chunk);
			if (written < chunk.byteLength) {
				this.#pending[0] = chunk.subarray(Math.max(written, 0));
				return;
			}
			this.#pending.shift();
		}
		if (this.#ending) socket.end();
	}
}

if (import.meta.main) {
	const connections = new Map<number, RelayConnection>();
	const emit = (frame: RelayFrame): void => {
		process.stdout.write(`${JSON.stringify(frame)}\n`);
	};
	let nextId = 0;
	const listen = (target: number): number =>
		Bun.listen<RelayConnection>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(socket) {
					const connection = new RelayConnection(nextId++);
					socket.data = connection;
					connections.set(connection.id, connection);
					connection.attach(socket);
					emit({ t: "open", id: connection.id, target });
				},
				data(socket, chunk) {
					emit({ t: "data", id: socket.data.id, d: chunk.toString("base64") });
				},
				drain(socket) {
					socket.data.flush();
				},
				close(socket) {
					if (connections.delete(socket.data.id)) emit({ t: "end", id: socket.data.id });
				},
			},
		}).port;
	emit({ t: "ready", ports: Array.from({ length: Number(process.argv[2]) }, (_, target) => listen(target)) });

	const onLine = splitLines(line => {
		const frame = JSON.parse(line) as RelayFrame;
		if (frame.t === "data") {
			connections.get(frame.id)?.push(Buffer.from(frame.d, "base64"));
		} else if (frame.t === "end") {
			const connection = connections.get(frame.id);
			connections.delete(frame.id);
			connection?.end();
		}
	});
	const decoder = new TextDecoder();
	for await (const chunk of Bun.stdin.stream()) onLine(decoder.decode(chunk, { stream: true }));
	process.exit(0);
}
