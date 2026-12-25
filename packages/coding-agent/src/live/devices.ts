import { listAudioDevices } from "@oh-my-pi/pi-natives";
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { SubmenuOption } from "../config/settings-defs";
import type { HostAudioDevices } from "./routes";
import { cfgLiveInputDevice, cfgLiveOutputDevice } from "./settings";

const NO_DEVICES: HostAudioDevices = { inputs: [], outputs: [] };

/** This machine's microphones and speakers; none when the audio backend cannot list them (a headless host). */
export function listHostAudioDevices(): HostAudioDevices {
	try {
		return listAudioDevices();
	} catch (cause) {
		logger.warn("Listing audio devices failed", { error: toError(cause).message });
		return NO_DEVICES;
	}
}

/** The settings panel's `live.inputDevice` / `live.outputDevice` choices: the system default, then each device. */
export function liveDeviceSettingOptions(): [string, SubmenuOption[]][] {
	const { inputs, outputs } = listHostAudioDevices();
	const choices = (devices: HostAudioDevices["inputs"]): SubmenuOption[] => [
		{ value: "", label: "System default" },
		...devices.map(device => ({ value: device.id, label: device.name })),
	];
	return [
		[cfgLiveInputDevice.id, choices(inputs)],
		[cfgLiveOutputDevice.id, choices(outputs)],
	];
}
