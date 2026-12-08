import { afterEach, describe, expect, it } from "bun:test";
import { resumeCommand } from "@oh-my-pi/pi-coding-agent/utils/resume-command";
import { APP_NAME, getActiveProfile, setProfile } from "@oh-my-pi/pi-utils/dirs";

describe("resumeCommand", () => {
	const originalProfile = getActiveProfile();
	afterEach(() => setProfile(originalProfile));

	// Profile sessions live under the profile's agent dir, so the hint must carry --profile (#9018).
	it.each([
		[undefined, `${APP_NAME} --resume abc123`],
		["personal", `${APP_NAME} --profile personal --resume abc123`],
	])("emits a runnable hint in profile %p", (profile, command) => {
		setProfile(profile);
		expect(resumeCommand("abc123")).toBe(command);
	});
});
