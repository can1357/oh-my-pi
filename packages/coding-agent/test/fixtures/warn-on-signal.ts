/** Preloaded into omp: logs a warning on SIGUSR2. */
import { logger } from "@oh-my-pi/pi-utils";

process.on("SIGUSR2", () => logger.warn("asked to warn"));
