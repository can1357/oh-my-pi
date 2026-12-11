import { ThemeToggle as StatsThemeToggle } from "@oh-my-pi/omp-stats/client/ThemeToggle";
import { collabTheme } from "../../lib/theme";

/** Shared theme toggle bound to the collab store and shell styling (used by the header and connect screen). */
export function ThemeToggle() {
	return <StatsThemeToggle store={collabTheme} className="sh-theme-toggle" iconSize={16} />;
}
