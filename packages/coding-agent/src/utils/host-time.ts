/** The formatter of {@link hostZone} and the `TZ` it was made under: a formatter keeps the zone it started with. */
let zoneFormat: { readonly tz: string | undefined; readonly format: Intl.DateTimeFormat } | undefined;

/** The host's time zone at `ms` (`PST`, `GMT+1`): an exact time drawn here may be read on a device in another zone. */
export function hostZone(ms: number): string {
	const tz = process.env.TZ;
	if (!zoneFormat || zoneFormat.tz !== tz)
		zoneFormat = { tz, format: new Intl.DateTimeFormat([], { timeZoneName: "short" }) };
	const parts = zoneFormat.format.formatToParts(ms);
	return parts.find(part => part.type === "timeZoneName")?.value ?? "";
}
