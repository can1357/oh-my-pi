/**
 * Subprocess entry for the fake agent: ACP over stdio. On stdin EOF it writes
 * its log to FAKE_VIBE_LOG (when set) so a test can see what the client did.
 */
import { AgentSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { emptyLog, type FakeMode, fakeAgent } from "./fake-agent";

const log = emptyLog();
const output = new WritableStream<Uint8Array>({
	write(chunk) {
		process.stdout.write(chunk);
	},
});
const connection = new AgentSideConnection(
	conn => fakeAgent(conn, (process.env.FAKE_VIBE_MODE ?? "script") as FakeMode, log, process.env.FAKE_VIBE_PIDFILE),
	ndJsonStream(output, Bun.stdin.stream()),
);
await connection.closed;
if (process.env.FAKE_VIBE_LOG) await Bun.write(process.env.FAKE_VIBE_LOG, JSON.stringify(log));
process.exit(0);
