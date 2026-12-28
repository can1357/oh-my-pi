import { A } from '@solidjs/router';
import { Icon, LinkButton, Pane, Section } from '@stencil-hq/ui';
import { For, Show } from 'solid-js';
import {
   type Capability,
   FEATURED_CAPABILITIES,
   MORE_CAPABILITIES,
   TOOL_FAMILIES,
} from './catalogue.data';
import './catalogue.css';

/** One primary capability row: tinted square glyph, title, one-line explanation, doc arrow. */
function FeaturedRow(props: { item: Capability }) {
   return (
      <A class={`oh-cap oh-cap--lead tone-${props.item.tone}`} href={props.item.doc}>
         <Show when={props.item.icon}>
            {icon => (
               <span class="oh-cap-glyph" aria-hidden="true">
                  <Icon name={icon()} size={16} />
               </span>
            )}
         </Show>
         <span class="oh-cap-body">
            <span class="oh-cap-head">
               <h3 class="oh-cap-title">{props.item.title}</h3>
               <Icon class="oh-cap-go" name="arrow-up-right" size={14} aria-hidden="true" />
            </span>
            <p class="oh-cap-line">{props.item.line}</p>
         </span>
      </A>
   );
}

/** One secondary capability row: quieter density, square colour pip, title, one-line explanation. */
function SecondaryRow(props: { item: Capability }) {
   return (
      <A class={`oh-cap oh-cap--more tone-${props.item.tone}`} href={props.item.doc}>
         <span class="oh-cap-head">
            <i class="oh-cap-pip" aria-hidden="true" />
            <h3 class="oh-cap-title">{props.item.title}</h3>
            <Icon class="oh-cap-go" name="arrow-up-right" size={12} aria-hidden="true" />
         </span>
         <p class="oh-cap-line">{props.item.line}</p>
      </A>
   );
}

/**
 * What is in the box: six featured capabilities with icons, six compact
 * secondary rows, and the built-in tools grouped by family.
 */
export function Catalogue() {
   return (
      <Section
         id="box"
         title="What is in the box"
         lede="Editor intelligence, debugger, subagents, browser, and shell—built in."
      >
         <Pane cols={18} bleed>
            <div class="oh-cap-grid oh-cap-grid--lead">
               <For each={FEATURED_CAPABILITIES}>{item => <FeaturedRow item={item} />}</For>
            </div>
            <div class="oh-cap-grid oh-cap-grid--more">
               <For each={MORE_CAPABILITIES}>{item => <SecondaryRow item={item} />}</For>
            </div>
         </Pane>
         <Pane
            cols={18}
            title="Tools"
            bleed
            tools={
               <span class="oh-roster-legend stencil">
                  <span>
                     <i class="oh-tool-led is-on" aria-hidden="true" />
                     On by default
                  </span>
                  <span>
                     <i class="oh-tool-led" aria-hidden="true" />
                     Setting-gated
                  </span>
               </span>
            }
         >
            <div class="oh-roster">
               <For each={TOOL_FAMILIES}>
                  {family => (
                     <section class="oh-family" aria-label={family.name}>
                        <h3 class="oh-family-name">{family.name}</h3>
                        <ul class="oh-family-tools">
                           <For each={family.tools}>
                              {tool => (
                                 <li class={tool.gated ? 'oh-tool is-gated' : 'oh-tool'}>
                                    <i
                                       class={tool.gated ? 'oh-tool-led' : 'oh-tool-led is-on'}
                                       aria-hidden="true"
                                    />
                                    <code>{tool.name}</code>
                                    <Show when={tool.gated}>
                                       <span class="oh-tool-note">off by default</span>
                                    </Show>
                                 </li>
                              )}
                           </For>
                        </ul>
                     </section>
                  )}
               </For>
            </div>
            <div class="oh-roster-foot">
               <span class="oh-roster-hint">
                  Pin the active set with <code>--tools read,edit,bash,…</code>
               </span>
               <LinkButton size="sm" href="/docs/tools" trailingIcon="arrow-right">
                  Built-in tools
               </LinkButton>
            </div>
         </Pane>
      </Section>
   );
}
