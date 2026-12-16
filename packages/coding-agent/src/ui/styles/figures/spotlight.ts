/**
 * The Spotlight notice (`text` role `omp.tool.spotlight`) and a read row's mark (`omp.tool.spotlight.mark`) are
 * native-only: the terminal draws nothing.
 */
import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";

defineRolePainter("text", "omp.tool.spotlight", () => EMPTY_BLOCK);
defineRolePainter("text", "omp.tool.spotlight.mark", () => EMPTY_BLOCK);
