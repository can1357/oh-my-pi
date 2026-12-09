/** @jsxImportSource @oh-my-pi/pi-tui */
import { createRoot, createSurface, startHost } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Transcript } from "../../src/ui/shell/transcript";
import "../../src/ui/styles";
import { initTheme } from "../../src/ui/theme/service";
import { copyToClipboard } from "../../src/utils/clipboard";

const URL = "https://km.sankuai.com/collabpage/2804645120";
const MARKDOWN = [
	`Paragraph with ${URL} and 中文内容 wrapped cleanly.`,
	"",
	"| Name | Link | Note |",
	"| --- | --- | --- |",
	`| Doc | ${URL} | 中文说明会折行显示 |`,
	"| Ref | English words wrap cleanly | ok |",
].join("\n");

initTheme();
let transcript!: Transcript;
const disposeTranscript = createRoot(dispose => {
	transcript = new Transcript();
	transcript.append(() => (
		<col role="omp.assistant">
			<md text={MARKDOWN} />
		</col>
	));
	transcript.append(() => (
		<tool
			role="omp.tool.bash"
			name="bash"
			status="done"
			title="Bash"
			term={{
				look: "bash",
				header: true,
				outcome: "success",
				result: true,
				expanded: false,
				previewLines: 3,
			}}
		>
			<col>
				<code key="input" text={`echo ${URL}`} />
				<ansi key="output" text={`pty bash wrapped line ${URL} end`} />
			</col>
		</tool>
	));
	return dispose;
});

const surface = createSurface(() => ({
	main: transcript.nodes(),
	dock: <rows lines={["composer"]} />,
}));

const done = Promise.withResolvers<void>();
const host = await startHost({
	surface,
	native: false,
	theme: () => currentTheme(),
	separator: transcript.separator,
	screen: () => "fullscreen",
	scrollbar: () => false,
	exitTranscript: () => false,
	copySelection: text => void copyToClipboard(text, { terminalOnly: true, passthrough: false }),
	onKey: key => {
		if (key.id === "q") {
			done.resolve();
			return true;
		}
		return false;
	},
});
host.setMouse("drag");

await done.promise;
await host.stop();
disposeTranscript();
process.exit(0);
