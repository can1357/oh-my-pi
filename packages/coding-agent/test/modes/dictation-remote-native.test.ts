/** Dictation from the real composer under Tern: the microphone button and a held key record at the viewer that used them. */
import { expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { cfgSttEnabled } from "@oh-my-pi/pi-coding-agent/stt/settings";
import * as microphone from "@oh-my-pi/pi-coding-agent/utils/microphone";
import type { TspReply } from "@oh-my-pi/pi-wire";
import { nativeShell } from "../helpers/native-shell";
import { useModeHarness } from "../helpers/tcodingagen19";

const harness = useModeHarness({ terminal: { columns: 120, rows: 32 } });

it.each(["button", "held key"])("records at the active viewer from its %s, last samples included", async gesture => {
	vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
	vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
	const heard: number[] = [];
	const recognized = Promise.withResolvers<void>();
	vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
		pushAudio: data => heard.push(...data),
		stop: async () => {
			recognized.resolve();
			return "spoken";
		},
		cancel: vi.fn(),
	});
	const host = vi.spyOn(microphone, "openMicrophone").mockRejectedValue(new Error("opened the host microphone"));
	const { mode } = harness;
	cfgSttEnabled.set(settings, true);
	mode.composer.setSpaceHold(["space"], mode.dictationSpaceHold(mode.composer));
	await using ui = await nativeShell(mode.shell, { features: ["mic-stream", "hold"] });
	const asked = (q: string) =>
		(ui.tern.sent("q") as { q: string; stream?: string; endpoint?: string; rate?: number }[]).filter(m => m.q === q);
	const reply = (r: TspReply) => {
		ui.tern.input({ type: "tsp", verb: "r", params: {}, body: JSON.stringify(r) });
		ui.tern.pump();
	};
	const press = (on: boolean) => {
		if (gesture === "button") ui.click("row", "dictation");
		else ui.send({ ev: "hold", sf: ui.sf, id: ui.node("editor", "input").id, key: "space", on });
	};

	ui.send({
		ev: "audio-endpoints",
		endpoints: [
			{ id: "3", label: "user@desk", mic: true },
			{ id: "7", label: "user@phone", mic: true },
		],
		active: "7",
		remote: true,
	});
	press(true);
	await vi.waitFor(() => expect(asked("mic-open")).toHaveLength(1));
	const { stream, ...open } = asked("mic-open")[0]!;
	expect(open).toEqual({ q: "mic-open", endpoint: "7", rate: 16000 });
	reply({ r: "mic-open", stream: stream!, rate: 16000 });
	ui.send({ ev: "mic-audio", stream: stream!, pcm: "AEA=", level: 0.5 });
	await vi.waitFor(() => expect(heard).toEqual([0.5]));

	press(false);
	await vi.waitFor(() => expect(asked("mic-close")).toEqual([{ q: "mic-close", stream }]));
	ui.send({ ev: "mic-audio", stream: stream!, pcm: "AMA=", level: 0.5 });
	reply({ r: "mic-close", stream: stream! });
	await recognized.promise;
	expect(heard).toEqual([0.5, -0.5]);
	await vi.waitFor(() => expect(mode.composer.text()).toContain("spoken"));
	expect(host).not.toHaveBeenCalled();
});

it("stops recording at the viewer before another program gets the terminal", async () => {
	vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
	vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
	const heard: number[] = [];
	vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
		pushAudio: data => heard.push(...data),
		stop: async () => "",
		cancel: vi.fn(),
	});
	const { mode } = harness;
	const warned = vi.spyOn(mode, "showWarning");
	cfgSttEnabled.set(settings, true);
	await using ui = await nativeShell(mode.shell, { features: ["mic-stream"] });
	const streams = (q: string) =>
		(ui.tern.sent("q") as { q: string; stream?: string }[]).filter(m => m.q === q).map(m => m.stream!);
	const reply = (r: TspReply) => {
		ui.tern.input({ type: "tsp", verb: "r", params: {}, body: JSON.stringify(r) });
		ui.tern.pump();
	};
	ui.send({
		ev: "audio-endpoints",
		endpoints: [{ id: "7", label: "user@phone", mic: true }],
		active: "7",
		remote: true,
	});
	ui.click("row", "dictation");
	await vi.waitFor(() => expect(streams("mic-open")).toHaveLength(1));
	const stream = streams("mic-open")[0]!;
	reply({ r: "mic-open", stream, rate: 16000 });
	ui.send({ ev: "mic-audio", stream, pcm: "AEA=", level: 0.5 });
	await vi.waitFor(() => expect(heard).toEqual([0.5]));

	let childRuns = false;
	const suspended = mode.suspend(async () => {
		childRuns = true;
	});
	await vi.waitFor(() => expect(streams("mic-close")).toEqual([stream]));
	// The viewer may still be sending: its packets belong to omp until it confirms the close.
	expect(childRuns).toBe(false);
	reply({ r: "mic-close", stream });
	await suspended;
	expect(childRuns).toBe(true);
	expect(warned).toHaveBeenCalledWith("Dictation stopped because omp released the terminal");
});

it("fails a start whose model finished loading while another program has the terminal", async () => {
	const cached = Promise.withResolvers<boolean>();
	const checking = vi.spyOn(downloader, "isSttModelCached").mockReturnValue(cached.promise);
	vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
	vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
		pushAudio: vi.fn(),
		stop: async () => "",
		cancel: vi.fn(),
	});
	const { mode } = harness;
	const warned = vi.spyOn(mode, "showWarning");
	cfgSttEnabled.set(settings, true);
	await using ui = await nativeShell(mode.shell, { features: ["mic-stream"] });
	ui.send({
		ev: "audio-endpoints",
		endpoints: [{ id: "7", label: "user@phone", mic: true }],
		active: "7",
		remote: true,
	});
	ui.click("row", "dictation");
	await vi.waitFor(() => expect(checking).toHaveBeenCalled());
	await mode.suspend(async () => {
		cached.resolve(true);
		await vi.waitFor(() =>
			expect(warned).toHaveBeenCalledWith("Dictation stopped because omp released the terminal"),
		);
	});
	const opened = () => ui.tern.sent("q").filter(m => (m as { q: string }).q === "mic-open");
	expect(opened()).toEqual([]);

	// Back from the other program, dictation works again.
	ui.click("row", "dictation");
	await vi.waitFor(() => expect(opened()).toHaveLength(1));
});
