/**
 * Runs the relay's RPCs against `chrome.debugger`, `chrome.tabs`, tab groups, downloads and the page overlay.
 */
import type { RelayRpcRequest } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { pastForeignFrames } from "../foreign-frames";
import { attachTab, detachTab, sendToTab } from "./attachments";
import { enqueueGroupOp, groupRelayTabs, isNonEmpty } from "./groups";
import { relayOverlay } from "./overlay-host";
import type { RelayLink } from "./relay";
import { allowAutomaticDownloads, downloadForTab, nameDownload, setDownloadNaming } from "./relay-events";
import { navigateTab, removeTab, selectTab, snapshot } from "./tabs";
import { isYielded, yieldedTabsLoaded } from "./yielded-tabs";

/** Run one relay RPC; `origin` is the link epoch it came in on, which alone can carry its answer. */
export async function runRelayRpc(request: RelayRpcRequest, origin: RelayLink): Promise<unknown> {
	await yieldedTabsLoaded();
	if ("tabId" in request && isYielded(request.tabId)) {
		throw new Error("another extension asked omp to stay out of this tab");
	}
	switch (request.op) {
		case "attach": {
			const attach = () => chrome.debugger.attach({ tabId: request.tabId }, "1.3");
			await attachTab(
				request.tabId,
				origin,
				request.clearForeignFrames
					? () => pastForeignFrames(request.tabId, attach, () => isYielded(request.tabId))
					: attach,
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
			const run = () =>
				request.clearForeignFrames
					? pastForeignFrames(request.tabId, send, () => isYielded(request.tabId))
					: send();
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
		case "nameDownloads":
			setDownloadNaming(request.active);
			return {};
		case "nameDownload":
			nameDownload(request.downloadId, request.filename);
			return {};
		case "download":
			return await downloadForTab(request.tabId, request.url);
		case "overlay":
			return await relayOverlay(request.tabId, request.action);
	}
}
