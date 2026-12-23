import { expect, it } from "bun:test";
import {
	BROWSER_LIVE_VIEW_EVENT_CHANNEL,
	type BrowserLiveViewEvent,
} from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/live-view";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { transcriptText } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

const subagentEventBus = new EventBus();
const h = useModeHarness({ eventBus: true, subagentEventBus, terminal: { columns: 400, rows: 20 } });

it("keeps every cloud tab's live view link in the transcript as later tabs and statuses arrive", () => {
	for (const tab of ["a", "b"]) {
		const event: BrowserLiveViewEvent = {
			tab,
			vendor: "Browserbase",
			session: "bb1",
			url: `https://live.example/${tab}`,
		};
		h.eventBus.emit(BROWSER_LIVE_VIEW_EVENT_CHANNEL, event);
	}
	h.mode.showStatus("Unrelated status");
	const transcript = transcriptText(h.mode.shell);
	expect(transcript).toContain("https://live.example/a");
	expect(transcript).toContain("https://live.example/b");
});

it("shows the live view link of a tab a subagent opened", () => {
	const event: BrowserLiveViewEvent = {
		tab: "child",
		vendor: "Steel",
		session: "sess-1",
		url: "https://live.example/child",
	};
	subagentEventBus.emit(BROWSER_LIVE_VIEW_EVENT_CHANNEL, event);
	expect(transcriptText(h.mode.shell)).toContain("https://live.example/child");
});
