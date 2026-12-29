/** A service whose cleanup records every TERM it received, including any sent during cleanup. */
let signals = 0;
process.on("SIGTERM", async () => {
	if (++signals !== 1) return;
	await Bun.sleep(Number(process.argv[2]));
	await Bun.write("cleaned", String(signals));
	process.exit(0);
});
process.stdout.write("ready\n");
await Bun.sleep(30_000);
