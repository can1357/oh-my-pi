import type { SearchSection } from '../src/docs/shell/search';

/** Use the actual rendered heading ids, including duplicate slug suffixes. */
export async function indexPage(html: string, href: string, title: string) {
   let row = { href, title, heading: '', text: '' };
   const rows: SearchSection[] = [row];
   let inHeading = false;
   const parser = new HTMLRewriter()
      .on('.prose h2[id], .prose h3[id]', {
         element(element) {
            row = { href: `${href}#${element.getAttribute('id')}`, title, heading: '', text: '' };
            rows.push(row);
            inHeading = true;
            element.onEndTag(() => {
               inHeading = false;
            });
         },
      })
      .on('.prose', {
         text(chunk) {
            if (inHeading) row.heading += chunk.text;
            else row.text += chunk.text;
         },
      });
   await parser.transform(new Response(html)).text();
   const clean = (value: string) =>
      value
         .replaceAll('&lt;', '<')
         .replaceAll('&gt;', '>')
         .replaceAll('&quot;', '"')
         .replaceAll('&#39;', "'")
         .replaceAll('&amp;', '&')
         .replace(/\s+/g, ' ')
         .trim();
   for (const section of rows) {
      section.heading = clean(section.heading);
      section.text = clean(section.text).toLowerCase();
   }
   return rows;
}
