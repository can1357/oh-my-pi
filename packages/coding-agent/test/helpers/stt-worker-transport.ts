import type { SttTransport, SttWorkerInbound, SttWorkerOutbound } from "../../src/stt/asr-protocol";
import { startSttWorker } from "../../src/stt/asr-worker";
import type { SttModelKey } from "../../src/stt/models";

/** In-process STT worker transport with correlated outbound-event waiters. */
export function createSttWorkerHarness() {
	const events: SttWorkerOutbound[] = [];
	const listeners = new Set<() => void>();
	let receive!: (message: SttWorkerInbound) => void;
	const transport: SttTransport = {
		send: event => {
			events.push(event);
			for (const listener of listeners) listener();
		},
		onMessage: handler => {
			receive = handler;
			return () => {};
		},
	};
	startSttWorker(transport);
	const send = (message: SttWorkerInbound): void => receive(message);
	const waitFor = (
		type: SttWorkerOutbound["type"],
		id: string,
		options: { rejectOnError?: boolean } = {},
	): Promise<SttWorkerOutbound> => {
		const { promise, resolve, reject } = Promise.withResolvers<SttWorkerOutbound>();
		const check = () => {
			const failed = options.rejectOnError
				? events.find(item => item.type === "error" && item.id === id)
				: undefined;
			if (failed?.type === "error") {
				listeners.delete(check);
				reject(new Error(failed.error));
				return;
			}
			const event = events.find(item => item.type === type && "id" in item && item.id === id);
			if (event) {
				listeners.delete(check);
				resolve(event);
			}
		};
		listeners.add(check);
		check();
		return promise;
	};
	const warm = async (id: string, modelKey: SttModelKey): Promise<boolean> => {
		send({ type: "warm", id, modelKey });
		const event = await waitFor("warmed", id, { rejectOnError: true });
		return event.type === "warmed" ? event.loaded : false;
	};
	const transcribe = async (id: string, modelKey: SttModelKey, audio = Float32Array.of(1)): Promise<string> => {
		send({ type: "transcribe", id, modelKey, audio });
		const event = await waitFor("transcription", id, { rejectOnError: true });
		return event.type === "transcription" ? event.text : "";
	};
	return { events, send, waitFor, warm, transcribe };
}
