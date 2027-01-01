/**
 * Whether this process renders natively. Apart from the host, so a component can
 * read it without loading the terminal driver and the TSP connection.
 */
import { type Accessor, signal } from "./reactive";

const native = signal(false);

/**
 * Whether a host in this process renders its surface natively (Tern) right
 * now (reactive): true from a native start until that host stops.
 */
export const nativeRendering: Accessor<boolean> = () => native();

/** Set by the host as its native surface starts and stops. */
export function setNativeRendering(value: boolean): void {
	native.set(value);
}
