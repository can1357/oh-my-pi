/** Picker fact formats shared by the screens: compact ages and their absolute times. */
import { formatCompactAge } from "@oh-my-pi/pi-utils";

/** A short node key for an arbitrary identity (ids with `/`, spaces or any length). */
export function stableKey(identity: string): string {
	return Bun.hash(identity).toString(36);
}

/** Compact age of `at` (`now`, `5m`, `3h`, `2d`, `1w`, `4mo`, `1y`). */
export function pickerAge(at: number, now = Date.now()): string {
	const seconds = Math.max(0, Math.floor((now - at) / 1000));
	return seconds < 60 ? "now" : formatCompactAge(seconds);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The local time behind an age, for its tooltip (`28 Sep 2026, 18:02`). */
export function pickerDate(at: number): string {
	const d = new Date(at);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${hh}:${mm}`;
}
