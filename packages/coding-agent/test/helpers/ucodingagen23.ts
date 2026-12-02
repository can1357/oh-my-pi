import { RpcClient, type RpcClientOptions } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Start an RpcClient against a scripted fake RPC server. The script announces `ready`, parses
 * stdin as JSONL, and passes each frame to `handle(frame)`, whose body is `handler(dir)`; it
 * may call `write(frame)` to answer. Call `stop()` to stop the client and remove `dir`.
 */
export async function startFakeRpcServer(
	handler: (dir: TempDir) => string,
	options: Omit<RpcClientOptions, "command"> = {},
): Promise<{ client: RpcClient; dir: TempDir; stop: () => Promise<void> }> {
	const dir = await TempDir.create("@omp-fake-rpc-server-");
	const scriptPath = dir.join("server.js");
	await Bun.write(
		scriptPath,
		`
function write(frame) {
	process.stdout.write(JSON.stringify(frame) + "\\n");
}
write({ type: "ready" });
let buffer = "";
process.stdin.on("data", chunk => {
	buffer += chunk.toString("utf8");
	let index = buffer.indexOf("\\n");
	while (index !== -1) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (line) handle(JSON.parse(line));
		index = buffer.indexOf("\\n");
	}
});
function respond(frame, data) {
	write({ id: frame.id, type: "response", command: frame.type, success: true, data });
}
function handle(frame) {
${handler(dir)}
}
`,
	);
	const client = new RpcClient({ ...options, command: [process.execPath, scriptPath] });
	const stop = async () => {
		await client.stop();
		await dir.remove().catch(() => {});
	};
	try {
		await client.start();
	} catch (error) {
		await stop();
		throw error;
	}
	return { client, dir, stop };
}
