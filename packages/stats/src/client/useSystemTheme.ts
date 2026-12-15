import { createThemeStore } from "./theme-store";

export type { SystemTheme, ThemePreference } from "./theme-store";

export const { useSystemTheme, useThemePreference, setThemePreference } = createThemeStore("omp-stats-theme");
