/**
 * A stand-in daemon endpoint for session lease tests. It accepts every connection and drops it at
 * once. It runs in its own process. A test thread blocked on a lease reply cannot stall it.
 * It prints `ready` once listening and `drop` for each dropped connection. Closing stdin stops it
 * and removes the socket.
 *
 * Usage is `bun lease-drop-listener.ts <unix socket path>`.
 */
import * as fs from "node:fs";

const socket = process.argv[2];
if (!socket) throw new Error("Usage: lease-drop-listener.ts <unix socket path>");
const server = Bun.listen({
	unix: socket,
	socket: {
		open(connection) {
			connection.end();
			process.stdout.write("drop\n");
		},
		data() {},
	},
});
process.stdout.write("ready\n");
for await (const _ of console) {
	// Hold the endpoint until the test closes stdin.
}
server.stop(true);
fs.rmSync(socket, { force: true });
