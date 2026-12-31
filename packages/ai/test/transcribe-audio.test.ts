import { expect, it, vi } from "bun:test";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";
import { type TranscriptionHandler, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { testModel } from "./helpers/uai7";

it("rejects a model without a transcription api before calling the provider's handler", () => {
	const handler = vi.fn<TranscriptionHandler>();
	const onDevice = testModel({ id: "whisper-small", api: "local-inference", provider: "local", kind: "stt" });

	expect(() =>
		transcribeAudio(
			onDevice,
			{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k" },
			handler,
		),
	).toThrow(ConfigurationError);
	expect(handler).not.toHaveBeenCalled();
});
