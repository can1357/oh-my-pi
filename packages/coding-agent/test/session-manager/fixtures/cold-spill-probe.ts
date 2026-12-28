import * as fs from "node:fs";
import * as os from "node:os";
import { ColdStore, readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";

// Exercise the named-spill exit path on POSIX too, without changing the test runner's platform.
if (process.platform !== "win32") Object.defineProperty(process, "platform", { value: "win32" });

const input = "x".repeat(65_536);
const holder = { content: input };
const store = ColdStore.open(process.cwd());
if (!store?.stow(holder, "content")) throw new Error("ColdStore did not stow content");
const verifyRead = () => {
	if (readColdTransiently(() => holder.content) !== input) throw new Error("Cold history did not round-trip");
};
verifyRead();
const name = fs.readdirSync(os.tmpdir()).find(name => name.startsWith(`.omp-cold-${process.pid}-`));
if (!name) throw new Error("No spill in the inherited temporary directory");
Object.assign(globalThis, { holder, store });
process.stdout.write(`${name}\n`);
if (process.argv[2] === "hold") {
	await Bun.stdin.text();
	verifyRead();
}
