import { launchHeadlessBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";

// Launches a process-local headless browser and reports where it listens. Once the parent writes a line to stdin it
// ends without closing the browser: `exit` exits normally, anything else dies by SIGKILL (no cleanup hook runs).
const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
process.stdout.write(`${JSON.stringify({ wsEndpoint, userDataDir, pid: browser.process()?.pid })}\n`);
for await (const line of console) {
	if (line === "exit") process.exit(0);
	process.kill(process.pid, "SIGKILL");
}
