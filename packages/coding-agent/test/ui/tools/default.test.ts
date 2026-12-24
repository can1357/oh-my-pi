import { afterEach, expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { defaultPresenter } from "../../../src/ui/tools/default";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const originalBindings = getKeybindings();
afterEach(() => setKeybindings(originalBindings));

test("generic card rows use the preset's branch and advertise the rebound expand key", () => {
	setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "f9" }));
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({
		id: "custom-1",
		name: "custom",
		presenter: defaultPresenter,
		args: { query: "weather" },
	});
	expect(plainToolRows(call, env)).toContain(`  '- query="weather"`);
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "Light rain" }] }, false);
	expect(plainToolRows(call, env)).toContain(" [F9: Expand]");
});

test("renders visible attachment indicators for audio-only and video-only tool results", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({
		id: "media-1",
		name: "custom",
		presenter: defaultPresenter,
		args: { path: "clip.mp4" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [
				{ type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 2.5 },
				{
					type: "video_data",
					data: "VklERU8=",
					mimeType: "video/mp4",
					width: 1280,
					height: 720,
					durationSeconds: 4,
				},
			],
		},
		false,
	);
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).not.toContain("(no output)");
	expect(rows).toContain("[Audio: [audio/mpeg] 2.5s]");
	expect(rows).toContain("[Video: [video/mp4] 1280x720 4.0s]");
});
