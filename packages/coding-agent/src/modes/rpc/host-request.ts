import { Snowflake } from "@oh-my-pi/pi-utils";

/** Settlement callbacks of one in-flight host round trip. */
export interface HostRequestHandlers<T> {
	resolve: (value: T) => void;
	reject: (error: Error) => void;
}

/**
 * Registers a host round trip under a fresh id in `pending`, shared by the RPC host-tool and host-URI bridges. The
 * entry settles at most once and unregisters itself; on abort, `onAbort(id)` sends the host's cancel frame and
 * returns the rejection error. The caller sends the request frame with the returned id.
 */
export function registerHostRequest<T, P extends HostRequestHandlers<T>>(
	pending: Map<string, P>,
	signal: AbortSignal | undefined,
	entry: (handlers: HostRequestHandlers<T>) => P,
	onAbort: (id: string) => Error,
): { id: string; promise: Promise<T> } {
	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let settled = false;

	const cleanup = () => {
		signal?.removeEventListener("abort", abort);
		pending.delete(id);
	};

	const abort = () => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(onAbort(id));
	};

	signal?.addEventListener("abort", abort, { once: true });
	pending.set(
		id,
		entry({
			resolve: value => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			},
			reject: error => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			},
		}),
	);
	return { id, promise };
}
