import { expect, test } from "bun:test";
import { runBun } from "./helpers/Ucodingagen30";

test("normal CLI startup keeps computer worker modules lazy", async () => {
	const cli = new URL("../src/cli.ts", import.meta.url).href;
	const probe = `import { runCli } from ${JSON.stringify(cli)}; await runCli(["--version"])`;
	// Eagerly evaluating the computer graph under --no-addons fails to load the desktop addon.
	const { exitCode, stderr } = await runBun(["--no-addons", "--eval", probe], import.meta.dir);
	expect(exitCode, stderr).toBe(0);
});
