/**
 * Read a daemon PID from stdin and attach with PTRACE_SEIZE. Until this tracer
 * is killed, Linux reports the daemon's exit to the tracer instead of its parent.
 */
import { dlopen, FFIType, read } from "bun:ffi";
import { constants } from "node:os";

const PTRACE_SEIZE = 0x4206;
let libc;
try {
	libc = dlopen("libc.so.6", {
		ptrace: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.u64], returns: FFIType.i64 },
		__errno_location: { args: [], returns: FFIType.ptr },
	});
} catch (error) {
	if (!(error instanceof Error && "code" in error && error.code === "ERR_DLOPEN_FAILED")) throw error;
	process.stdout.write("no libc\n");
	process.exit(0);
}

process.stdout.write("ready\n");
const pid = Number(await Bun.stdin.text());
if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid test daemon PID");
if (libc.symbols.ptrace(PTRACE_SEIZE, pid, 0n, 0n) !== 0n) {
	const errno = read.i32(libc.symbols.__errno_location()!);
	if (errno === constants.errno.EPERM || errno === constants.errno.EACCES) {
		process.stdout.write("denied\n");
	} else if (errno === constants.errno.ENOSYS) {
		process.stdout.write("unavailable\n");
	} else {
		throw new Error(`PTRACE_SEIZE of ${pid} failed with errno ${errno}`);
	}
} else {
	process.stdout.write("attached\n");
	setInterval(() => {}, 60_000);
}
