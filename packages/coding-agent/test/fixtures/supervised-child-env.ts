import { Shell } from "@oh-my-pi/pi-natives";
import { attachRestartSupervisor } from "../../src/cli/restart-supervisor";

// Run as the supervisor's IPC child; report what a bash-tool child sees.
const attached = attachRestartSupervisor();
const probe = "console.log(JSON.stringify({ connected: process.connected, fd: process.env.NODE_CHANNEL_FD ?? null }))";
let output = "";
await new Shell().run({ command: `'${process.execPath}' -e '${probe}'` }, (_err, chunk) => {
	output += chunk;
});
process.stdout.write(`${JSON.stringify({ attached, child: JSON.parse(output.trim()) })}\n`);
process.exit(0);
