/**
 * One omp launch on the inherited stdin, for terminal breadcrumb tests:
 * `save <topic>` records a session, `continue <file>` writes the topic of the
 * session `--continue` picks. Agent dir and cwd come from `TURN_DIR`.
 */
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

const [action, argument] = process.argv.slice(2);
const dir = process.env.TURN_DIR;
if (!dir || !argument) throw new Error("usage: TURN_DIR=<dir> continue-turn.ts save|continue <argument>");
setAgentDir(path.join(dir, "agent"));
const cwd = path.join(dir, "project");

if (action === "save") {
	const session = SessionManager.create(cwd);
	session.appendMessage({ role: "user", content: argument, timestamp: Date.now() });
	session.appendMessage(makeAssistantMessage());
	await session.flush();
	await session.close();
} else {
	const session = await SessionManager.continueRecent(cwd);
	const topics = session
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
	await session.close();
	await Bun.write(argument, topics.join(","));
}
