/** What omp writes from Return to its settled first screen: `[ms, text]`, `frames` of it numbered. */
interface Launch {
   end: number;
   frames: number;
   events: [at: number, text: string][];
}

/** One turn a channel adds to the session; every id it introduces starts with `~`. */
interface Segment {
   /** Where the interesting part starts, in ms; what is before it runs fast. */
   good: number;
   /** Where the turn stops, on the last frame of the interesting part. */
   end: number;
   /** The nodes it leaves in the transcript. */
   roots: string[];
   /** `[ms, ops]`, the ops as JSON text. */
   frames: [at: number, ops: string][];
}

/** The recorded session (`session.gen.ts`): omp's launch, then a turn per channel, playable in any order. */
export interface SessionRecording<Id extends string> {
   launch: Launch;
   channels: Record<Id, Segment>;
}

/** The running omp session on one pane. */
export interface Session<Id extends string> {
   /**
    * Adds the turn of `id` to the transcript: on the first call after
    * submitting `omp` and launching it, afterwards in the same running
    * session. A turn still playing lands whole first.
    */
   play(id: Id): void;
   /** Lets `ms` of real time pass; false once the last frame is on screen. */
   advance(ms: number): boolean;
   /** Lands what is left of the current turn at once. */
   finish(): void;
}

/** How much faster than recorded a turn runs until its good part. */
const FAST = 6;

/** Turns kept in the transcript; older ones are far above the pane's top edge. */
const KEPT = 3;

const encoder = new TextEncoder();

/** Runs `recording` on `sink`, a pane that shows the pending prompt. */
export function createSession<Id extends string>(
   recording: SessionRecording<Id>,
   sink: { feed(bytes: Uint8Array, at: number): void }
): Session<Id> {
   const { launch, channels } = recording;
   /** What is still to be written, on the session's own clock. */
   let pending: { at: number; text: string }[] = [];
   /** Nodes each kept turn left in the transcript, oldest first. */
   const turns: string[][] = [];
   let launched = false;
   let clock = 0;
   let fastUntil = 0;
   let end = 0;
   let visit = 0;
   let sequence = launch.frames;

   const frame = (ops: string): string => {
      sequence += 1;
      return `\x1b_tsp;f;{"sf":"s:1","s":${sequence},"ops":${ops}}\x1b\\`;
   };
   const write = () => {
      const due = pending.findIndex(event => event.at > clock);
      const ready = due === -1 ? pending : pending.slice(0, due);
      pending = due === -1 ? [] : pending.slice(due);
      for (const event of ready) sink.feed(encoder.encode(event.text), Math.round(event.at));
   };
   const finish = () => {
      clock = end;
      write();
   };

   return {
      play(id) {
         finish();
         if (!launched) {
            launched = true;
            for (const [at, text] of launch.events) pending.push({ at: clock + at, text });
            end = clock + launch.end;
         }
         visit += 1;
         const start = end;
         const own = (text: string) => text.replaceAll('"~', `"v${visit}:`);
         const { frames, roots, good, end: length } = channels[id];
         const gone = turns.length >= KEPT ? turns.shift() : undefined;
         if (gone) {
            pending.push({ at: start, text: frame(JSON.stringify(gone.map(root => ['del', root]))) });
         }
         for (const [at, ops] of frames) pending.push({ at: start + at, text: frame(own(ops)) });
         turns.push(roots.map(root => root.replace('~', `v${visit}:`)));
         fastUntil = start + good;
         end = start + length;
      },
      advance(ms) {
         const fast = Math.min(ms, Math.max(0, fastUntil - clock) / FAST);
         clock = Math.min(end, clock + fast * FAST + (ms - fast));
         write();
         return clock < end;
      },
      finish,
   };
}
