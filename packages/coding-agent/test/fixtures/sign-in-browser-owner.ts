import { captureBrowserSession } from "@oh-my-pi/pi-coding-agent/utils/browser-session";

// Starts a browser sign-in and exits 0 while it is still open, once the stub browser reports by SIGUSR2 that it was
// launched. A sign-in that settles first exits 1.
process.on("SIGUSR2", () => process.exit(0));
await captureBrowserSession({ url: "https://sign-in.test/", cookieNames: ["session"] }).catch(error =>
	console.error(error),
);
process.exit(1);
