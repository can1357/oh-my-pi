import type { ImageContent, SessionEntry, TextContent } from "@oh-my-pi/pi-wire";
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

it("renders IRC traffic as cards with the message body, never the harness envelope", () => {
	const irc = (id: string, customType: string, details: Record<string, unknown>, content: string): SessionEntry => ({
		type: "custom_message",
		id,
		parentId: null,
		timestamp: TIMESTAMP,
		customType,
		content,
		details,
		display: true,
	});
	const html = render({
		entries: [
			irc(
				"in",
				"irc:incoming",
				{ id: "m1", from: "Scout", message: "found **two** callers" },
				"<irc>\nIncoming IRC message from agent `Scout`:\n\nfound **two** callers\n\nIf response expected, reply via `write`\n</irc>",
			),
			irc(
				"relay",
				"irc:relay",
				{ from: "Anna", to: "Ben", body: "rebased" },
				"[IRC `Anna` → `Ben`]\n\nrebased",
			),
			message("steer", {
				role: "user",
				content: '[Wait interrupted by message]\n<irc from="parent" agent="Main">\nkeep going\n</irc>',
				parentIrc: { from: "Main", body: "keep going" },
				timestamp: 1,
			}),
		],
	});
	expect(html).not.toContain("irc&gt;");
	expect(html).not.toContain("<irc");
	expect(html).not.toContain("reply via");
	expect(countElements(html, ".tr-irc")).toBe(3);
	expect(countElements(html, ".tr-irc .tr-md strong")).toBe(1);
	expect(html).toContain("IRC ← Scout");
	expect(html).toContain("IRC Anna → Ben");
	expect(html).toContain("IRC ← Main");
	expect(html).toContain("keep going");
	expect(countElements(html, ".tr-row--user")).toBe(0);
});

it("renders a background result as a system notice without losing its Markdown or image", () => {
	const notice = (id: string, customType: string, content: string | (TextContent | ImageContent)[]): SessionEntry => ({
		type: "custom_message",
		id,
		parentId: null,
		timestamp: TIMESTAMP,
		customType,
		content,
		display: true,
	});
	const html = render({
		entries: [
			notice("result", "async-result", [
				{ type: "text", text: '<system-notice id="job">\nBackground job **done**.\n</system-notice>' },
				{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
			]),
			notice("notify", "async-notify", "<system-notice>\nBackground job output matched /ready/.\n</system-notice>"),
		],
	});

	expect(html).not.toContain("system-notice");
	expect(countElements(html, 'aside[aria-label="System notice"]')).toBe(2);
	expect(html).toContain("Background job output matched /ready/.");
	expect(countElements(html, 'aside[aria-label="System notice"] strong')).toBe(1);
	expect(countElements(html, 'aside[aria-label="System notice"] img')).toBe(1);
});

it("does not turn a prompt or an incomplete envelope into a system notice", () => {
	const html = render({
		entries: [
			userEntry("host", "<system-notice>Literal host text</system-notice>"),
			{
				type: "custom_message",
				id: "guest",
				parentId: null,
				timestamp: TIMESTAMP,
				customType: "collab-prompt",
				content: "<system-notice>Literal guest text</system-notice>",
				display: true,
			},
			{
				type: "custom_message",
				id: "incomplete",
				parentId: null,
				timestamp: TIMESTAMP,
				customType: "async-notify",
				content: "<system-notice>\nTruncated notice",
				display: true,
			},
		],
	});

	expect(countElements(html, 'aside[aria-label="System notice"]')).toBe(0);
	expect(html).toContain("&lt;system-notice&gt;Literal host text&lt;/system-notice&gt;");
	expect(html).toContain("&lt;system-notice&gt;Literal guest text&lt;/system-notice&gt;");
	expect(html).toContain("&lt;system-notice&gt;<br>Truncated notice");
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
