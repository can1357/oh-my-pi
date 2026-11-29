<system-reminder>
Your bash calls left {{count}} process{{#if plural}}es{{/if}} running:
{{#each processes}}
- pid {{pid}} ({{kind}}, started {{age}} ago): `{{command}}`
{{/each}}

An inherited session tag is not proof of ownership. NEVER adopt or kill another tool's self-managed daemon; report any cleanup risk instead.
For jobs you intentionally backgrounded: use `o2ctl services add <name> <pid>` if they need supervision; stop them if no longer needed.
{{#if hasAmpersand}}
`&` processes not registered as a service are killed when this session ends.
{{/if}}
{{#if hasNohup}}
`nohup` processes already survive session cleanup; they do not need registration to stay alive.
{{/if}}
</system-reminder>
