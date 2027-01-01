/**
 * Preloaded into a test daemon (`BUN_OPTIONS=--preload=…`) to give it the fault
 * that `PI_TEST_DAEMON_FAULT` names, for the `TestDaemon.dispose` tests.
 */
import { dlopen, FFIType, read } from "bun:ffi";
import { constants } from "node:os";
import { UnitTable } from "../../src/daemon/units";

function stop(): void {
	process.kill(process.pid, "SIGSTOP");
}

const fault = process.env.PI_TEST_DAEMON_FAULT;
switch (fault) {
	// Stops before it answers the fixture's first cleanup request.
	case "stop-on-list": {
		const list = UnitTable.prototype.list;
		UnitTable.prototype.list = function (this: UnitTable, operation) {
			stop();
			return list.call(this, operation);
		};
		break;
	}
	// Answers shutdown, then stops instead of exiting.
	case "stop-at-exit":
		process.on("exit", stop);
		break;
	// Yama's ptrace_scope 1 requires an explicit grant for the sibling tracer.
	// The tracer's attach checks whether the kernel permits it.
	case "traceable": {
		const tracerPid = Number(process.env.PI_TEST_DAEMON_TRACER_PID);
		if (!Number.isSafeInteger(tracerPid) || tracerPid <= 0) throw new Error("Invalid test tracer PID");
		const PR_SET_PTRACER = 0x59616d61;
		const libc = dlopen("libc.so.6", {
			prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		const result = libc.symbols.prctl(PR_SET_PTRACER, BigInt(tracerPid), 0n, 0n, 0n);
		const errno = result === 0 ? undefined : read.i32(libc.symbols.__errno_location()!);
		libc.close();
		const { EACCES, EINVAL, ENOSYS, EPERM } = constants.errno;
		if (errno === undefined || errno === EPERM || errno === EACCES || errno === ENOSYS) break;
		// Kernels without Yama reject PR_SET_PTRACER but can allow PTRACE_SEIZE.
		if (errno === EINVAL && !(await Bun.file("/proc/sys/kernel/yama/ptrace_scope").exists())) break;
		throw new Error(`PR_SET_PTRACER for ${tracerPid} failed with errno ${errno}`);
	}
	default:
		throw new Error(`Unknown PI_TEST_DAEMON_FAULT: ${fault}`);
}
