import {
   Callout as Note,
   CodeBlock,
   Command as CommandLine,
   type CommandProps,
   CopyButton,
   Icon,
   InstallTabs as InstallPicker,
   Kbd as Keycap,
   type KbdProps,
   type Tone,
} from '@stencil-hq/ui';
import { type JSX, splitProps } from 'solid-js';
import { INSTALL_METHODS } from './install';
import './mdx.css';

/** Props of the docs `<Callout>`: the tone picks the rail, `lead` is the bold opening word. */
interface CalloutProps {
   tone?: Tone;
   lead?: string;
   children?: JSX.Element;
}

/** A note set apart from the text; `> [!NOTE]`-style blockquotes compile to this too. */
function Callout(props: CalloutProps) {
   return (
      <Note class="dx-note" tone={props.tone ?? 'blue'} lead={props.lead}>
         {props.children}
      </Note>
   );
}

/** A numbered procedure: wraps `<Step>`s and counts them. */
function Steps(props: { children?: JSX.Element }) {
   return <ol class="dx-steps">{props.children}</ol>;
}

/** One step of a `<Steps>` procedure: a numbered plate, its title, then any Markdown. */
function Step(props: { title: string; children?: JSX.Element }) {
   return (
      <li class="dx-step">
         <p class="dx-step-title">{props.title}</p>
         <div class="dx-step-body">{props.children}</div>
      </li>
   );
}

/** A grid of `<CardLink>` plates. */
function Cards(props: { children?: JSX.Element }) {
   return <div class="dx-cards">{props.children}</div>;
}

/** A link plate: a title, one line about where it leads, and an arrow. */
function CardLink(props: { href: string; title: string; children?: JSX.Element }) {
   return (
      <a class="dx-card" href={props.href}>
         <span class="dx-card-title">{props.title}</span>
         <span class="dx-card-line">{props.children}</span>
         <Icon class="dx-card-arrow" name="arrow-right" size={14} aria-hidden="true" />
      </a>
   );
}

/** One key of a shortcut, set inline so a chord written `<Kbd>Ctrl</Kbd>+<Kbd>K</Kbd>` never breaks across lines. */
function Kbd(props: KbdProps) {
   const [local, rest] = splitProps(props, ['class']);
   return <Keycap {...rest} class={local.class ? `dx-kbd ${local.class}` : 'dx-kbd'} />;
}

/** A copyable command line, held to the text measure. */
function Command(props: CommandProps) {
   return (
      <div class="dx-command">
         <CommandLine {...props} />
      </div>
   );
}

/** The five install methods as tabs over one copyable command. */
function InstallTabs() {
   return (
      <div class="dx-install">
         <InstallPicker methods={INSTALL_METHODS} aria-label="Install method" />
      </div>
   );
}

/** Attributes of a highlighted fence: the `pre` Shiki emits, stamped with its language. */
type FenceProps = JSX.HTMLAttributes<HTMLPreElement> & { 'data-lang'?: string };

/** A fenced code block: the highlighted `pre` in a recessed plate with its language and a copy key. */
function Fence(props: FenceProps) {
   const [local, rest] = splitProps(props, ['data-lang']);
   let pre: HTMLPreElement | undefined;
   const lang = () => {
      const name = local['data-lang'];
      return name === undefined || name === 'text' ? undefined : name;
   };
   return (
      <CodeBlock
         class="dx-fence"
         lang={lang()}
         actions={
            <CopyButton text={() => pre?.textContent ?? ''} label="Copy code" size="sm" />
         }
      >
         <pre
            ref={element => {
               pre = element;
            }}
            {...rest}
         />
      </CodeBlock>
   );
}

/**
 * What every docs page can use without importing it: the components of the docs MDX
 * contract, and the fence that replaces a plain `pre`.
 */
export const mdxComponents = {
   Callout,
   Steps,
   Step,
   Cards,
   CardLink,
   Kbd,
   Command,
   InstallTabs,
   pre: Fence,
};
