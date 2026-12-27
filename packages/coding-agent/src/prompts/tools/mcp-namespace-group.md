Methods of `{{ name }}.{{ group }}`; call as in `help://eval/{{ name }}`: JavaScript `await {{ name }}.{{ group }}.<method>({ …args })`, Python `await {{ name }}.{{ group }}.<method>(arg=…)`.
{% for method in methods %}
## {{ name }}.{{ group }}.{{ method.name }} (`{{ method.tool }}`)
{{ method.description }}
```ts
type Args = {{ method.schema }};
```
{% endfor %}
