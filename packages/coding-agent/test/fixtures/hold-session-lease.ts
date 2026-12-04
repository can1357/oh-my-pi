/**
 * Holds the ownership lease of the session id given as its argument, as another omp process writing that session
 * would: it prints `held` once it holds the lease, and keeps it until its stdin ends.
 */
import { tryAcquireSessionLease } from "../../src/session/session-storage";

const sessionId = process.argv[2];
if (!sessionId) throw new Error("hold-session-lease: pass the session id");
const lease = tryAcquireSessionLease(sessionId);
if (!lease) throw new Error(`hold-session-lease: another process holds ${sessionId}`);
process.stdout.write("held\n");
await Bun.stdin.text();
lease.release();
