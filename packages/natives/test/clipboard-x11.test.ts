import { test } from "bun:test";
import * as path from "node:path";
import { readLines } from "@oh-my-pi/pi-utils/stream";
import { spawnText } from "./helpers/tnatives1";

// PR CI can run against the published addon rather than this checkout's Rust.
test.skipIf(
	process.platform !== "linux" ||
		!Bun.which("Xvfb") ||
		!Bun.which("xclip") ||
		process.env.GITHUB_EVENT_NAME === "pull_request",
)(
	"concurrent X11 clipboard reads return both the payload and the absent format",
	async () => {
		const server = Bun.spawn(["Xvfb", "-displayfd", "1", "-nolisten", "tcp", "-noreset"], {
			stdout: "pipe",
			stderr: "inherit",
		});
		const lines = readLines(server.stdout, AbortSignal.timeout(3_000));
		try {
			const { value } = await lines.next();
			const display = new TextDecoder().decode(value).trim();
			if (!/^\d+$/.test(display)) throw new Error("Xvfb did not report a display number");

			const probe = path.join(import.meta.dir, "fixtures", "clipboard-x11-probe.ts");
			const { exitCode, stderr } = await spawnText([process.execPath, probe], {
				env: { ...process.env, DISPLAY: `:${display}`, WAYLAND_DISPLAY: "", WAYLAND_SOCKET: "", XAUTHORITY: "" },
				killAfterMs: 8_000,
			});
			if (exitCode !== 0) throw new Error(`Clipboard probe exited with ${exitCode}: ${stderr}`);
		} finally {
			server.kill();
			await server.exited;
			await lines.return(undefined);
		}
	},
	15_000,
);
