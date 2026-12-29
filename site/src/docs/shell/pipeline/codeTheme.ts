import type { ThemeRegistration } from 'shiki';

/**
 * Builds the Shiki theme of one polarity. Every colour is a palette token, not a value, so
 * code is printed in whatever inks the app's palette sets (on omp.sh: magenta for the accent
 * family, cyan for the second) and follows a pinned subtree like any other lettering. Both
 * polarities therefore share one scope map and differ only in name and type.
 */
function codeTheme(name: string, type: 'light' | 'dark'): ThemeRegistration {
   const text = 'var(--ink-2)';
   const strong = 'var(--ink)';
   const faint = 'var(--ink-3)';
   const accent = 'var(--blue)';
   const accentInk = 'var(--blue-ink)';
   const second = 'var(--purple)';
   const secondInk = 'var(--purple-ink)';
   const fault = 'var(--red-ink)';
   return {
      name,
      type,
      colors: { 'editor.background': 'var(--well)', 'editor.foreground': text },
      tokenColors: [
         {
            scope: ['comment', 'punctuation.definition.comment', 'string.comment'],
            settings: { foreground: faint, fontStyle: 'italic' },
         },
         {
            scope: [
               'punctuation',
               'meta.brace',
               'keyword.operator',
               'punctuation.separator.key-value',
               'meta.separator',
            ],
            settings: { foreground: faint },
         },
         {
            scope: [
               'keyword',
               'storage',
               'storage.type',
               'storage.modifier',
               'keyword.control',
               'keyword.operator.new',
               'keyword.operator.expression',
               'variable.language',
               'entity.name.tag',
               'punctuation.definition.heading',
               'markup.heading',
            ],
            settings: { foreground: accent },
         },
         {
            scope: [
               'string',
               'string.quoted',
               'string.template',
               'punctuation.definition.string',
               'markup.inline.raw',
               'markup.fenced_code.block',
               'markup.underline.link',
            ],
            settings: { foreground: accentInk },
         },
         {
            scope: [
               'constant.numeric',
               'constant.language',
               'constant.character',
               'constant.character.escape',
               'constant.other.placeholder',
               'variable.other.constant',
               'variable.other.normal.shell',
               'punctuation.definition.variable',
            ],
            settings: { foreground: second },
         },
         {
            scope: [
               'entity.name.type',
               'entity.name.class',
               'entity.name.namespace',
               'entity.other.inherited-class',
               'support.type',
               'support.class',
               'constant.other.option',
               'variable.parameter.option',
               'entity.other.attribute-name',
            ],
            settings: { foreground: secondInk },
         },
         {
            scope: [
               'entity.name.function',
               'support.function',
               'meta.function-call',
               'entity.name.command',
               'variable.function',
               'support.type.property-name',
               'entity.name.tag.yaml',
               'meta.object-literal.key',
               'markup.bold',
            ],
            settings: { foreground: strong },
         },
         {
            scope: ['variable', 'variable.other', 'variable.parameter', 'meta.embedded'],
            settings: { foreground: text },
         },
         { scope: ['markup.italic'], settings: { fontStyle: 'italic' } },
         { scope: ['markup.inserted', 'markup.changed'], settings: { foreground: secondInk } },
         { scope: ['markup.deleted', 'invalid', 'invalid.illegal'], settings: { foreground: fault } },
      ],
   };
}

/** Code inks on the lit wall. */
export const codeLight = codeTheme('omp-light', 'light');

/** Code inks on the dark wall. */
export const codeDark = codeTheme('omp-dark', 'dark');
