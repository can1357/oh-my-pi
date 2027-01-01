export interface SearchSection {
   href: string;
   title: string;
   heading: string;
   text: string;
}

/** Keep title-only hits in the existing page groups. Prefer headings to body hits. */
export function searchSections(rows: SearchSection[], words: string[]) {
   const headings: SearchSection[] = [];
   const bodies: SearchSection[] = [];
   if (!words.length) return [];
   for (const row of rows) {
      const title = row.title.toLowerCase();
      const heading = row.heading.toLowerCase();
      const terms = words.filter(word => !title.includes(word));
      if (!terms.length) continue;
      if (terms.every(word => heading.includes(word))) headings.push(row);
      else if (terms.every(word => heading.includes(word) || row.text.includes(word))) bodies.push(row);
   }
   return [...headings, ...bodies];
}
