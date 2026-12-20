import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgyStreamRun, resumePendingTool } from "../../src/antigravity/stream";

const id = "abcdefabcdefabcdefabcdef";
const home = join(homedir(), ".gemini", "antigravity-accounts", id);
fs.mkdirSync(home, { recursive: true });
const target = join(process.cwd(), "written.txt");

function createRun(session: string) {
	return new AgyStreamRun({
		session,
		prefix: "test:",
		account: { id, email: "probe@example.com", home },
		cwd: process.cwd(),
		model: "gemini-4-carbon",
		prompt: [{ type: "text", text: "write the file" }],
		readOnly: false,
		noTools: false,
		unlock: () => {},
	});
}

function waitForEvent(run: AgyStreamRun, signal: AbortSignal) {
	return run.nextEvent(signal);
}

const deniedRun = createRun("denied");
await deniedRun.start();
const deniedEvent = await waitForEvent(deniedRun, AbortSignal.timeout(2_000));
if (deniedEvent?.type !== "tool") throw new Error("Denied probe did not emit a tool event.");
await Bun.sleep(50);
const deniedExists = await Bun.file(target).exists();
deniedRun.cancel();

const approvedRun = createRun("approved");
await approvedRun.start();
const approvedEvent = await waitForEvent(approvedRun, AbortSignal.timeout(2_000));
if (approvedEvent?.type !== "tool") throw new Error("Approved probe did not emit a tool event.");
resumePendingTool(approvedEvent.call.id);
let approved = false;
for (let attempt = 0; attempt < 100; attempt++) {
	if (await Bun.file(target).exists()) {
		approved = true;
		break;
	}
	await Bun.sleep(20);
}
approvedRun.cancel();
console.log(JSON.stringify({ deniedExists, approved, tool: approvedEvent.call.mapped.name }));
