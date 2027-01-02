/** A thread as subagents run on: stores the catalog it is sent, and reports how long that blocked it and when it is done. */
import {
	type ComposedCatalog,
	composedCatalogWrites,
	writeComposedCatalog,
} from "@oh-my-pi/pi-coding-agent/config/composed-catalog";

declare const self: Worker;
self.onmessage = async ({ data }: MessageEvent<{ catalog: ComposedCatalog; cacheDbPath: string }>) => {
	const startedAt = performance.now();
	writeComposedCatalog(data.catalog, data.cacheDbPath);
	await Bun.sleep(1);
	postMessage(performance.now() - startedAt);
	await composedCatalogWrites();
	postMessage("stored");
};
