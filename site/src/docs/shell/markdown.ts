import { SITE } from '../../site/links';
import { INSTALL_METHODS } from './install';
import type { DocsMeta } from './pages';

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;
const FENCE = /^\s*(```|~~~)/;
/** `<Command text="…" />`, with the text in double quotes, single quotes or a braced string. */
const COMMAND = /^\s*<Command\s+text=(?:"([^"]*)"|'([^']*)'|\{'([^']*)'\})(.*)\/>\s*$/;
const CARD = /^\s*<CardLink href="([^"]*)" title="([^"]*)">(.*)<\/CardLink>\s*$/;
const STEP = /^\s*<Step title="([^"]*)">\s*$/;
const CALLOUT = /^\s*<Callout\b([^>]*)>\s*$/;
const LEAD = /\blead="([^"]*)"/;
/** Wrapper tags that leave nothing behind in Markdown. */
const WRAPPER = /^\s*<\/?(?:Steps|Cards)>\s*$|^\s*<\/Step>\s*$/;

/** A callout being copied as a blockquote: its bold lead-in, and whether its first line is still to come. */
interface Quote {
   lead: string | undefined;
   opening: boolean;
}

/**
 * The page as plain Markdown, the way the original site serves `/docs/<slug>.md`: a `#` title,
 * the lede as a quote, then the source without frontmatter and with site links made absolute.
 * The docs components are written out as the Markdown they stand for (steps as numbered
 * titles, cards as a link list, commands as fences, callouts as quotes, keys as `<kbd>`).
 */
export function pageMarkdown(meta: DocsMeta, source: string): string {
   const out: string[] = [];
   let fenced = false;
   let step = 0;
   let quote: Quote | undefined;

   const emit = (line: string) => {
      const text = quote ? (line === '' ? '>' : `> ${line}`) : line;
      // Dropped wrapper tags leave runs of blank lines behind: one is kept.
      if (!fenced && !quote && text === '' && out[out.length - 1] === '') return;
      out.push(text);
   };

   for (const raw of source.replace(FRONTMATTER, '').trim().split('\n')) {
      if (FENCE.test(raw)) {
         fenced = !fenced;
         emit(raw);
         continue;
      }
      if (fenced) {
         emit(raw);
         continue;
      }
      if (WRAPPER.test(raw)) {
         if (raw.includes('<Steps>')) step = 0;
         continue;
      }
      if (quote && raw.trim() === '</Callout>') {
         while (out[out.length - 1] === '>') out.pop();
         quote = undefined;
         continue;
      }
      const callout = CALLOUT.exec(raw);
      if (callout) {
         quote = { lead: LEAD.exec(callout[1])?.[1], opening: true };
         continue;
      }
      if (raw.trim() === '<InstallTabs />') {
         for (const method of INSTALL_METHODS)
            emit(`- ${method.label} (${method.hint}): \`${method.command}\``);
         continue;
      }
      const command = COMMAND.exec(raw);
      if (command) {
         emit(command[4].includes('prompt={false}') ? '```text' : '```sh');
         emit(command[1] ?? command[2] ?? command[3]);
         emit('```');
         continue;
      }
      const card = CARD.exec(raw);
      if (card) {
         emit(`- [${card[2]}](${card[1]}): ${card[3]}`.replaceAll('](/docs', `](${SITE}/docs`));
         continue;
      }
      const stepTitle = STEP.exec(raw)?.[1];
      if (stepTitle !== undefined) {
         step += 1;
         emit(`**${step}. ${stepTitle}**`);
         continue;
      }
      let line = raw
         .replaceAll('<Kbd>', '<kbd>')
         .replaceAll('</Kbd>', '</kbd>')
         .replaceAll('](/docs', `](${SITE}/docs`);
      if (quote?.opening) {
         // The blank line after the opening tag is not part of the note.
         if (line === '') continue;
         if (quote.lead !== undefined) line = `**${quote.lead}** ${line}`;
         quote.opening = false;
      }
      emit(line);
   }

   const lede = meta.lede ? `> ${meta.lede}\n\n` : '';
   return `# ${meta.title}\n\n${lede}${out.join('\n').trim()}\n`;
}
