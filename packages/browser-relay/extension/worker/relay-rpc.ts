/**
 * Runs the relay's RPCs against `chrome.debugger`, `chrome.tabs`, tab groups, downloads and the page overlay.
 */
import type { RelayRpcRequest } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { pastForeignFrames } from "../foreign-frames";
import { attachTab, detachTab, sendToTab } from "./attachments";
import { enqueueGroupOp, groupRelayTabs, isNonEmpty } from "./groups";
import { relayOverlay } from "./overlay-host";
import { nameDownload, setDownloadNaming } from "./download-names";
import { isDiscoveryLink, type RelayLink } from "./relay";
import { allowAutomaticDownloads, downloadForTab, rememberDownloadOwner } from "./relay-events";
import { navigateTab, removeTab, selectTab, snapshot } from "./tabs";

/** Run one relay RPC; `origin` is the link epoch it came in on, which alone can carry its answer. */
export async function runRelayRpc(request: RelayRpcRequest, origin: RelayLink): Promise<unknown> {
	switch (request.op) {
		case "attach": {
			const attach = () => chrome.debugger.attach({ tabId: request.tabId }, "1.3");
			await attachTab(
				request.tabId,
				origin,
				request.clearForeignFrames ? () => pastForeignFrames(request.tabId, attach) : attach,
			);
			return {};
		}
		case "detach":
			await detachTab(request.tabId, origin);
			return {};
		case "send": {
			const send = () =>
				chrome.debugger.sendCommand(
					request.sessionId ? { tabId: request.tabId, sessionId: request.sessionId } : { tabId: request.tabId },
					request.method,
					request.params,
				);
			const run = () => (request.clearForeignFrames ? pastForeignFrames(request.tabId, send) : send());
			if (request.sessionId) return await run();
			return await sendToTab(request.tabId, origin, request.method, request.params, run);
		}
		case "createTab": {
			const tab = await chrome.tabs.create({ url: request.url, active: request.active ?? true });
			const snap = snapshot(tab);
			if (!snap) throw new Error("created tab has no id");
			// The relay failed this call when its link ended, so nobody learns this tab's id to close it later.
			if (!origin.open) void removeTab(snap.tabId).catch(() => {});
			return { tab: snap };
		}
		case "removeTab":
			await removeTab(request.tabId);
			return {};
		case "activateTab":
			await selectTab(request.tabId);
			return {};
		case "navigateTab":
			return { tab: await navigateTab(request.tabId, request.action, request.url, request.timeoutMs) };
		case "group":
			return await enqueueGroupOp(() => groupRelayTabs(request.tabIds, request.title, request.color));
		case "ungroup": {
			const { tabIds } = request;
			if (isNonEmpty(tabIds)) await enqueueGroupOp(() => chrome.tabs.ungroup(tabIds).catch(() => {}));
			return {};
		}
		case "allowDownloads":
			return await allowAutomaticDownloads(request.url);
		case "downloadReserved": {
			// Chrome can reuse a path after the original file was moved or deleted. A late
			// wait must not move whichever file happens to be there now.
			if (request.downloadId !== undefined) {
				const [source] = await chrome.downloads.search({ id: request.downloadId });
				if (!source?.exists || source.state !== "complete" || !source.filename) return true;
				const [latest] = await chrome.downloads.search({ filename: source.filename, orderBy: ["-startTime"], limit: 1 });
				if (latest?.id !== source.id) return true;
			}
			// One snapshot: a resumable item can switch states between separate state queries.
			const name = request.filename.toLowerCase();
			const filenameRegex = "(?i)" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
			const items = await chrome.downloads.search({ filenameRegex, limit: 0 });
			return items.some(item =>
				(item.state === "in_progress" || (item.state === "interrupted" && item.canResume)) &&
				item.filename.split(/[\\/]/).pop()?.toLowerCase() === name
			);
		}
		case "nameDownloads":
			setDownloadNaming(origin, request.active);
			return {};
		case "rememberDownloadOwner":
			if (isDiscoveryLink(origin)) void rememberDownloadOwner(request.downloadId, request.tabId);
			return {};
		case "nameDownload":
			nameDownload(origin, request.downloadId, request.uniqueFilename ?? request.filename);
			return {};
		case "download":
			return await downloadForTab(request.tabId, request.url);
		case "overlay":
			return await relayOverlay(request.tabId, request.action);
	}
}
