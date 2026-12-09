import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Shell } from "../../src/ui/shell/shell";
import { ReadGroup, ReadGroupBlock } from "../../src/ui/transcript/read-group";
import { AssistantMessageBlock } from "../../src/ui/transcript/messages/assistant-message";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { assistantMessage } from "../helpers/ucodingagen12";
import "../../src/ui/tools";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
	process.stderr.write("expected TTY stdio in PTY child\n");
	process.exit(2);
}

await Settings.init({ inMemory: true });
const theme = loadThemeSync("dark");
setCurrentTheme(theme);

const thinkingMessage = assistantMessage(
	[{ type: "thinking", thinking: "first thought line one\nfirst thought line two", duration: 4000 }],
	{ timestamp: 1_700_000_000_000 },
);

const bashCall = new ToolCall({ id: "pty-bash", name: "bash", args: { command: "seq 0 23" } });
bashCall.setArgsComplete();
bashCall.setExecutionStarted();
bashCall.updateResult(
	{ content: [{ type: "text", text: Array.from({ length: 24 }, (_, i) => `out-line-${i}`).join("\n") }] },
	false,
);
bashCall.seal();

const readGroup = new ReadGroup({ showContentPreview: true });
const codeA = Array.from({ length: 12 }, (_, i) => `const a${i} = ${i};`).join("\n");
readGroup.updateArgs({ path: "src/a.ts" }, "a");
readGroup.updateResult(
	{ content: [{ type: "text", text: codeA }], details: { displayContent: { text: codeA } } },
	false,
	"a",
);
readGroup.seal();

const shell = new Shell();
const hideThinking = signal(false);
shell.transcript.append(() =>
	jsx(AssistantMessageBlock, { model: { message: thinkingMessage, finalized: true, hideThinking } }),
);
shell.transcript.append(() => jsx(ToolBlock, { call: bashCall }));
shell.transcript.append(() => ReadGroupBlock({ group: readGroup }));
shell.dock.slot("composer").set(() => jsx("rows", { lines: ["composer"] }));

const done = Promise.withResolvers<void>();
const finish = () => done.resolve();
process.on("SIGTERM", finish);
process.on("SIGINT", finish);

await shell.start({
	theme: () => theme,
	native: false,
	screen: () => "fullscreen",
	copyOnSelect: () => true,
	spinnerInterval: 0,
	reduceMotion: () => true,
	onKey: key => {
		if (key.id === "q") {
			finish();
			return true;
		}
		return false;
	},
});

await done.promise;
await shell.stop();
