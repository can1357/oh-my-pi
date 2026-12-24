import { vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";

/**
 * A real `streamSink` on a file. `holdNext()` makes the OS hold the next fd write: its bytes land at once, but its
 * completion callback waits for `release()`, as a write the OS still holds does.
 */
export function heldFileSink() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-driver-held-"));
	const file = path.join(dir, "out.bin");
	const fd = fs.openSync(file, "a");
	const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd });
	const released = Promise.withResolvers<void>();
	const submitted = Promise.withResolvers<void>();
	const writes = vi.spyOn(fs, "write");
	return {
		sink,
		size: () => fs.statSync(file).size,
		text: () => fs.readFileSync(file, "utf8"),
		holdNext: (): Promise<void> => {
			writes.mockImplementationOnce(
				Object.assign(
					(...args: unknown[]) => {
						const callback = args.at(-1);
						if (typeof callback !== "function") throw new Error("fs.write without a callback");
						const written: unknown = Reflect.apply(fs.writeSync, fs, args.slice(0, -1));
						void released.promise.then(() => Reflect.apply(callback, undefined, [null, written, args[1]]));
						submitted.resolve();
					},
					{ __promisify__: fs.write.__promisify__ },
				),
			);
			return submitted.promise;
		},
		release: () => released.resolve(),
		cleanup: () => {
			released.resolve();
			writes.mockRestore();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}
