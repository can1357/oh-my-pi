/**
 * Worker entry (`__omp_worker_wrapped_gif`): renders each {@link WrappedGifRequest} it receives with
 * {@link renderWrappedGif} and replies with the GIF or the error text.
 */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import type { WrappedCard } from "../modes/view-model/overlays/wrapped";
import { renderWrappedGif } from "./share";

/** The cards to render and the year the GIF's footer names. */
export interface WrappedGifRequest {
	readonly cards: readonly WrappedCard[];
	readonly year: number;
}

/** The GIF (its buffer transferred), or why rendering failed. */
export type WrappedGifReply = { readonly gif: Uint8Array } | { readonly error: string };

if (!parentPort) throw new Error("Wrapped GIF worker: missing parent port");
const port = parentPort;
async function render(message: unknown): Promise<void> {
	const { cards, year } = message as WrappedGifRequest;
	try {
		const gif = await renderWrappedGif(cards, year);
		port.postMessage({ gif } satisfies WrappedGifReply, [gif.buffer]);
	} catch (error) {
		port.postMessage({ error: String(error) } satisfies WrappedGifReply);
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(render);
else port.on("message", render);
