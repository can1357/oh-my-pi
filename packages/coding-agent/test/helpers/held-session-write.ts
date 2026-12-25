import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, setBackgroundSessionWrites } from "@oh-my-pi/pi-coding-agent/session/session-storage";

export interface HeldSessionWrites {
	release(): void;
	/** Settles with the held append. */
	finished: Promise<void>;
}

/**
 * Turns background session writes on and stops the append worker inside a real write: an append to a
 * full pipe, which only {@link release} lets finish. Later appends queue behind it. POSIX only.
 */
export function holdSessionWrites(dir: string): HeldSessionWrites {
	const pipe = path.join(dir, "held.jsonl");
	const made = Bun.spawnSync(["mkfifo", pipe]);
	if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
	const fd = fs.openSync(pipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
	const page = Buffer.alloc(4096);
	const untilWouldBlock = (step: () => unknown): void => {
		for (;;) {
			try {
				step();
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EAGAIN") return;
				throw error;
			}
		}
	};
	untilWouldBlock(() => fs.writeSync(fd, page));
	setBackgroundSessionWrites(true);
	const writer = new FileSessionStorage().openWriter(pipe, { managed: true });
	const done = Promise.withResolvers<void>();
	const queued = writer.appendQueued?.("held\n", error => (error ? done.reject(error) : done.resolve()));
	if (!queued) throw new Error("The held append was not queued");
	return { release: () => untilWouldBlock(() => fs.readSync(fd, page)), finished: done.promise };
}
