import { listAudioDevices } from "@oh-my-pi/pi-natives";
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { SubmenuOption } from "../config/settings-defs";
import type { HostAudioDevices } from "./routes";
import { cfgSttInputDevice } from "../stt/settings";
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

/**
 * The settings panel's `live.inputDevice` / `live.outputDevice` / `stt.inputDevice` choices: the
 * system default, then each device.
 */
export function audioDeviceSettingOptions(): [string, SubmenuOption[]][] {
	const { inputs, outputs } = listHostAudioDevices();
	const choices = (devices: HostAudioDevices["inputs"]): SubmenuOption[] => {
		const named = new Map<string, number>();
		for (const device of devices) named.set(device.name, (named.get(device.name) ?? 0) + 1);
		return [
			{ value: "", label: "System default" },
			// Identical devices (two of the same USB mic) share a name; the id tells them apart.
			...devices.map(device => ({
				value: device.id,
				label: named.get(device.name)! > 1 ? `${device.name} (${device.id})` : device.name,
			})),
		];
	};
	const microphones = choices(inputs);
	return [
		[cfgLiveInputDevice.id, microphones],
		[cfgLiveOutputDevice.id, choices(outputs)],
		[cfgSttInputDevice.id, microphones],
	];
}
