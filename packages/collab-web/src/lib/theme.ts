import { createThemeStore } from "@oh-my-pi/omp-stats/client/theme-store";

/** The collab guest client's single theme store, persisted separately from the stats dashboard. */
export const collabTheme = createThemeStore("omp-collab-theme");
