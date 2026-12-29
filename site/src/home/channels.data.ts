import type { TernFilm } from '@stencil-hq/ui';

/** The channels' ids: each names its turn in the recorded session and its films under `./casts/films`. */
export type ChannelId =
   | 'dap'
   | 'ttsr'
   | 'irc'
   | 'advisor'
   | 'collab'
   | 'web'
   | 'conflict'
   | 'codemod';

/** The shape the films are shot in: `narrow` for a phone. */
export type GridSize = 'wide' | 'narrow';

/** One channel: its lettering and what its turn in the session shows. */
export interface Channel {
   id: ChannelId;
   label: string;
   caption: string;
   /** Text alternative: what the pane shows, start to end. */
   description: string;
}

const FILES = import.meta.glob<string>('./casts/films/*', {
   eager: true,
   query: '?url',
   import: 'default',
});

/** Width over height of the panes the films are shot in. */
const ASPECT: Record<GridSize, number> = { wide: 1834 / 1600, narrow: 710 / 1208 };

/**
 * The film of `channel`'s turn in the session, from where the channel before
 * it left the pane; without a channel, the shell prompt before the first, with
 * `omp` typed and not yet submitted. `scripts/films.ts` makes them.
 */
export function filmOf(channel: Channel | undefined, grid: GridSize): TernFilm {
   const file = (suffix: string) =>
      FILES[`./casts/films/${channel?.id ?? 'pending'}.${grid}.${suffix}`] ?? '';
   return {
      track: file('json'),
      atlas: { light: file('light.webp'), dark: file('dark.webp') },
      poster: { light: file('still.light.webp'), dark: file('still.dark.webp') },
      label:
         channel?.description ??
         'A shell prompt in ~/stencil on main, with omp typed and not yet submitted.',
      aspect: ASPECT[grid],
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
