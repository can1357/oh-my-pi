/** The real subagent worker, which answers each `session://` URL sent on the channel with what it reads there. */
import "../../src/thread/subagent-worker-entry";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { SessionProtocolHandler } from "../../src/internal-urls/session-protocol";

const channel = new BroadcastChannel("session-read-worker");

channel.onmessage = async event => {
	const { url, cwd }: { url: string; cwd: string } = event.data;
	try {
		const { content } = await new SessionProtocolHandler().resolve(parseInternalUrl(url), { cwd });
		channel.postMessage({ content });
	} catch (error) {
		channel.postMessage({ content: `failed: ${String(error)}` });
	}
};
