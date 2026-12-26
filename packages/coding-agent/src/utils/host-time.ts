/** The host's time zone at `ms` (`PST`, `GMT+1`): an exact time drawn here may be read on a device in another zone. */
export function hostZone(ms: number): string {
	const parts = new Intl.DateTimeFormat([], { timeZoneName: "short" }).formatToParts(ms);
	return parts.find(part => part.type === "timeZoneName")?.value ?? "";
}
