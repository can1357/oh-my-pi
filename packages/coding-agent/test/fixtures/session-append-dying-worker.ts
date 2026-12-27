/**
 * The append worker, ending inside the write of a line that begins with "dies": after none, half or all of
 * the line's bytes reached the file, as its second word says.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const write = fs.writeSync;
const dyingWrite = (fd: number, buf: Buffer, offset: number, length: number): number => {
	const [first, share] = buf.toString("utf8").split(" ");
	if (first !== "dies") return write(fd, buf, offset, length);
	const bytes = share === "none" ? 0 : share === "half" ? length >> 1 : length;
	if (bytes > 0) write(fd, buf, offset, bytes);
	// Long enough for the test to block on the append.
	Bun.sleepSync(300);
	process.exit(0);
};
fs.writeSync = dyingWrite as typeof fs.writeSync;
syncBuiltinESMExports();
require("../../src/session/session-append-worker");
