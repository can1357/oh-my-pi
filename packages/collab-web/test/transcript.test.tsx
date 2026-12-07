import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import "./transcript-dom-shim";
import { followTranscriptTail, Transcript, updateTranscriptTailLock } from "../src/components/transcript/Transcript";
import type { ActiveTool } from "../src/lib/client";
import { assistant, message, TIMESTAMP, userEntry } from "./helpers/Ucollabweb1";

function render(props: Partial<React.ComponentProps<typeof Transcript>> = {}): string {
	return renderToStaticMarkup(
		<Transcript entries={[]} stream={null} streamDone activeTools={new Map()} working={false} {...props} />,
	);
}

function countElements(html: string, selector: string): number {
	let count = 0;
	new HTMLRewriter()
		.on(selector, {
			element() {
				count++;
			},
		})
		.transform(html);
	return count;
}

it("uses active args for a single running card, replacing the working shimmer", () => {
	const call = { type: "toolCall", id: "call", name: "probe_tool", arguments: { target: "stale-target" } } as const;
	const active: ActiveTool = {
		toolCallId: call.id,
		toolName: call.name,
		args: { target: "effective-target" },
		startedAt: 1,
	};
	const entries = [message("reply", assistant([call]))];
	const html = render({ entries, activeTools: new Map([[call.id, active]]), working: true });
	expect(countElements(html, ".tv-card")).toBe(1);
	expect(countElements(html, '[aria-label="running"]')).toBe(1);
	expect(html).toContain("effective-target");
	expect(html).not.toContain("stale-target");
	expect(html).not.toContain("thinking…");
	expect(render({ working: true })).toContain("thinking…");
});

it("renders both host strings and guest text blocks as user Markdown", () => {
	const html = render({
		entries: [
			userEntry("host", "Use `code`"),
			{
				type: "custom_message",
				id: "guest",
				parentId: "host",
				timestamp: TIMESTAMP,
				customType: "collab-prompt",
				content: [{ type: "text", text: "Guest uses **Markdown**" }],
				details: { from: "guest" },
				display: true,
			},
		],
	});
	expect(countElements(html, ".tr-row--user .tr-md code")).toBe(1);
	expect(countElements(html, ".tr-row--user .tr-md strong")).toBe(1);
});

it("follows the tail when live, but preserves manual scroll until the next reconnect", () => {
	const element = { scrollTop: 0, scrollHeight: 1_000, clientHeight: 200 };
	const lock = { current: false };
	followTranscriptTail(element, lock, true);
	expect(lock.current).toBe(true);
	expect(element.scrollTop).toBe(1_000);

	element.scrollTop = 600;
	updateTranscriptTailLock(element, lock);
	expect(lock.current).toBe(false);
	element.scrollHeight = 1_200;
	followTranscriptTail(element, lock);
	expect(element.scrollTop).toBe(600);
	followTranscriptTail(element, lock, true);
	expect(lock.current).toBe(true);
	expect(element.scrollTop).toBe(1_200);
});

it("mounts only the newest 100 entries and offers the rest", () => {
	const html = render({ entries: Array.from({ length: 102 }, (_, i) => userEntry(`message-${i}-end`)) });
	expect(countElements(html, ".tr-row--user")).toBe(100);
	expect(html).toContain("message-101-end");
	expect(html).toContain("message-2-end");
	expect(html).not.toContain("message-1-end");
	expect(html).toContain("show 2 earlier");
});
