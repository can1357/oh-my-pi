// Child process for acp-session-delete.test.ts: writes a persisted session under argv[2], reports its
// transcript path and id on stdout, then holds the session's ownership lease until stdin closes.
import { SessionManager } from "../src/session/session-manager";

const manager = await SessionManager.create(process.argv[2]!);
await manager.ensureOnDisk();
await manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);
await manager.flush();
const sessionId = (manager.getHeader() as { id: string }).id;
process.stdout.write(`${manager.getSessionFile()}\n${sessionId}\n`);
for await (const _ of console) {
}
