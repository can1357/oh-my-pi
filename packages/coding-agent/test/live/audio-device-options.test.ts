import { afterEach, describe, expect, it, vi } from "bun:test";
import { audioDeviceSettingOptions } from "@oh-my-pi/pi-coding-agent/live/devices";
import * as natives from "@oh-my-pi/pi-natives";

describe("audioDeviceSettingOptions", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("tells identically named microphones apart by id while storing the raw id", () => {
		vi.spyOn(natives, "listAudioDevices").mockReturnValue({
			inputs: [
				{ id: "pulse:usb-mic-1", name: "USB Mic", isDefault: false },
				{ id: "pulse:usb-mic-2", name: "USB Mic", isDefault: false },
				{ id: "pulse:brio", name: "BRIO", isDefault: true },
			],
			outputs: [],
		});
		const options = new Map(audioDeviceSettingOptions());
		expect(options.get("stt.inputDevice")).toEqual([
			{ value: "", label: "System default" },
			{ value: "pulse:usb-mic-1", label: "USB Mic (pulse:usb-mic-1)" },
			{ value: "pulse:usb-mic-2", label: "USB Mic (pulse:usb-mic-2)" },
			{ value: "pulse:brio", label: "BRIO" },
		]);
		expect(options.get("live.inputDevice")).toEqual(options.get("stt.inputDevice"));
	});
});
