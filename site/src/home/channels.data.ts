import type { TernScenario, Theme } from '@stencil-hq/ui';
import opening from './casts/opening.ompcast?url';

/** The channels' ids: each names its turn in the recorded session and its stills under `./casts`. */
export type ChannelId =
   | 'dap'
   | 'ttsr'
   | 'irc'
   | 'advisor'
   | 'collab'
   | 'web'
   | 'conflict'
   | 'codemod';

/** The shape the stills are shot in: `narrow` for a phone. */
export type GridSize = 'wide' | 'narrow';

/** One channel: its lettering and what its turn in the session shows. */
export interface Channel {
   id: ChannelId;
   label: string;
   caption: string;
   /** Text alternative: what the pane shows, start to end. */
   description: string;
}

const POSTERS = import.meta.glob<string>('./casts/posters/*.webp', {
   eager: true,
   query: '?url',
   import: 'default',
});

/** Size of the stills' panes, in CSS px. */
const SIZE: Record<GridSize, { width: number; height: number }> = {
   wide: { width: 917, height: 788 },
   narrow: { width: 355.4, height: 596 },
};

/**
 * The session's opening as `TernLive` takes it: a shell prompt with `omp`
 * typed and not yet submitted. Its still is that prompt, or the last frame of
 * channel `still`.
 */
export function openingOf(grid: GridSize, still: ChannelId | 'pending'): TernScenario {
   const poster = (palette: Theme) => POSTERS[`./casts/posters/${still}.${grid}.${palette}.webp`] ?? '';
   const { width, height } = SIZE[grid];
   // Where the pane can never run the same still stands in for it, exact and legible.
   const approximation = (palette: Theme) => async () =>
      `<svg viewBox="0 0 ${width} ${height}"><image href="${poster(palette)}" width="${width}" height="${height}"/></svg>`;
   return {
      cast: opening,
      poster: { light: poster('light'), dark: poster('dark') },
      approximation: { light: approximation('light'), dark: approximation('dark') },
      label: 'A shell prompt in ~/stencil on main, with omp typed and not yet submitted.',
      aspect: width / height,
      still: 0,
   };
}

/** The eight channels, in the order scrolling steps through them. */
export const CHANNELS: readonly Channel[] = [
   {
      id: 'dap',
      label: 'debugger',
      caption: 'lldb-dap stops at the breakpoint and dumps the locals',
      description:
         'omp launches ./demo under lldb-dap. It stops at the breakpoint in xorshift32, shows the source line and dumps x, acc and shift.',
   },
   {
      id: 'ttsr',
      label: 'stream rules',
      caption: 'a rule aborts the stream and retries in place',
      description:
         'omp starts to write println!. Two rules cut the stream mid-sentence and rewind it; the retried answer logs through tracing.',
   },
   {
      id: 'irc',
      label: 'subagents',
      caption: 'two workers fan out and report their findings',
      description:
         'The Task tool starts two subagents, ShellAudit and FilesAudit. Both work side by side, then return their findings.',
   },
   {
      id: 'advisor',
      label: 'advisor',
      caption: 'a second model files a concern inline',
      description:
         'omp reports pagination and an upload handler done. The advisor files a blocker, a concern and a nit, and omp turns to the blocker.',
   },
   {
      id: 'collab',
      label: 'collab',
      caption: 'a sealed session join link and QR',
      description:
         'omp opens a sealed room and prints its join link and the link as a QR code.',
   },
   {
      id: 'web',
      label: 'web',
      caption: 'web_search brings sources and a cited answer',
      description:
         'web_search returns five sources and a cited answer: the current stable Rust release is 1.90.0.',
   },
   {
      id: 'conflict',
      label: 'conflict resolution',
      caption: 'a merge conflict resolved at conflict://1',
      description:
         'omp reads src/session.ts, finds one merge conflict and writes theirs to conflict://1; the diff shows the markers gone.',
   },
   {
      id: 'codemod',
      label: 'codemod',
      caption: 'ast_edit stages, resolve applies atomically',
      description:
         'ast_edit proposes a console.log to log.debug migration across three files; resolve applies all four replacements at once.',
   },
];

/** Two-digit plate number of the channel at `index`, e.g. `03`. */
export function channelNumber(index: number): string {
   return String(index + 1).padStart(2, '0');
}
