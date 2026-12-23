MCP server {% for server in servers %}{{ ", " if not loop.first }}`{{ server }}`{% endfor %} as the eval global `{{ name }}`: one async method per server tool.

- JavaScript: `await {{ name }}.<method>({ …args })`. Python: `await {{ name }}.<method>(arg=…)`, or pass one dict.
{% if groups %}
- {% if methods %}Most methods are{% else %}Every method is{% endif %} grouped: `await {{ name }}.<group>.<method>(…)`. Each group's schemas are at `help://eval/{{ name }}.<group>`; read it before calling.
{% endif %}
- A call resolves to bare text or structured data when it contains only one of them. Tool errors throw.
- A result with both text and structured data, or with images, audio or resources, resolves to `{ text, structured?, images?, audio?, resources? }`. Read `text` as well as `structured`; the text may contain details absent from the structured summary.
  - `images`/`audio`: `local://mcp/…` files; see an image with `await tool.read({ path })` or the `read` tool.
  - `resources`: `{ uri, name?, description?, mimeType? }` plus `text` (embedded text) or `path` (embedded binary, saved under `local://mcp/`); a link has neither: `await read("mcp://<uri>")` returns its text, `await tool.read({ path: "mcp://<uri>" })` shows an image or document.
- Each method runs the session tool it is listed with; that tool's approval policy applies.

{% for method in methods %}
## {{ name }}.{{ method.name }} (`{{ method.tool }}`)
{{ method.description }}
```ts
type Args = {{ method.schema }};
```
{% endfor %}
{% if groups %}
## Groups
{% for group in groups %}
- `{{ name }}.{{ group.name }}` (`help://eval/{{ name }}.{{ group.name }}`): {% for method in group.methods %}{{ ", " if not loop.first }}{{ method }}{% endfor %}
{% endfor %}
{% endif %}
{% if resources %}
## Resources
Read one with `await read("mcp://<uri>")`; fill a template's `{placeholders}` first.
{% for resource in resources %}
- `{{ resource.uri }}`{% if resource.template %} (template){% endif %}{% if resource.name %} — {{ resource.name }}{% endif %}{% if resource.description %}: {{ resource.description }}{% endif %}
{% endfor %}
{% if omittedResources %}
- …and {{ omittedResources }} more.
{% endif %}
{% endif %}
