import { logger } from "@oh-my-pi/pi-utils";

import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { ModelUsageLedger } from "../session/model-usage-journal";
import { runSharpshooterConsolidation, sharpshooterNextConsolidationAt } from "./consolidate";
import { readSharpshooterState, sharpshooterBankDir } from "./paths";
import { sharpshooterQueueDepth } from "./queue";

import { cfgSharpshooterIntervalMinutes } from "./settings";

const SCHEDULER_TICK_MS = 60_000;

export interface StartSharpshooterSchedulerOptions {
	agentDir: string;
	cwd: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
	getSessionProvider?: () => string | undefined;
	/** Session journal scheduled passes bill; like `sessionId`, the first live session to own the pass. */
	usageLedger?: Partial<ModelUsageLedger>;
	getObfuscator?: () => SecretObfuscator | undefined;
}

interface SchedulerRegistration {
	options: StartSharpshooterSchedulerOptions;
}

interface SchedulerEntry {
	timer: NodeJS.Timeout;
	registrations: SchedulerRegistration[];
}

const schedulers = new Map<string, SchedulerEntry>();

function activeSchedulerRegistration(entry: SchedulerEntry): SchedulerRegistration | undefined {
	return (
		entry.registrations.find(reg => reg.options.getObfuscator?.()?.obfuscates() === true) ?? entry.registrations[0]
	);
}

export function startSharpshooterScheduler(options: StartSharpshooterSchedulerOptions): () => void {
	const bankDir = sharpshooterBankDir(options.agentDir, options.cwd);
	const registration: SchedulerRegistration = { options };
	const existing = schedulers.get(bankDir);
	if (existing) {
		existing.registrations.push(registration);
		return createDisposer(bankDir, existing, registration);
	}

	const entry: SchedulerEntry = {
		timer: undefined as unknown as NodeJS.Timeout,
		registrations: [registration],
	};
	const tick = async (): Promise<void> => {
		const active = activeSchedulerRegistration(entry);
		if (!active) return;
		try {
			const [depth, state] = await Promise.all([
				sharpshooterQueueDepth(active.options.agentDir, active.options.cwd),
				readSharpshooterState(active.options.agentDir, active.options.cwd),
			]);
			const intervalMinutes = cfgSharpshooterIntervalMinutes.get(active.options.settings);
			const due = Date.now() >= sharpshooterNextConsolidationAt(state, intervalMinutes);
			if (depth === 0 && !due) return;
			await runSharpshooterConsolidation(active.options);
		} catch (error) {
			logger.debug("sharpshooter scheduler tick failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const timer = setInterval(() => void tick(), SCHEDULER_TICK_MS);
	timer.unref();
	entry.timer = timer;
	schedulers.set(bankDir, entry);
	void tick();
	return createDisposer(bankDir, entry, registration);
}

function createDisposer(bankDir: string, entry: SchedulerEntry, registration: SchedulerRegistration): () => void {
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		const current = schedulers.get(bankDir);
		if (current !== entry) return;
		const idx = current.registrations.indexOf(registration);
		if (idx !== -1) current.registrations.splice(idx, 1);
		if (current.registrations.length > 0) return;
		clearInterval(current.timer);
		schedulers.delete(bankDir);
	};
}
