Error: a <fieldset> holds radios that each carry a different `name`, so each is a group of its own:
{% for fieldset in fieldsets %}
- {% if fieldset.legend %}<fieldset> "{{ fieldset.legend }}"{% else %}An untitled <fieldset>{% endif %}: {{ fieldset.names | join(", ") }}
{% endfor %}

A preselected radio of one group is submitted together with the user's pick in another, so the answer holds two values for one question. Give every option of a question the same `name` with its own `value`:
```html
<fieldset>
  <legend>Session store</legend>
  <label><input type="radio" name="store" value="sqlite" checked> SQLite</label>
  <label><input type="radio" name="store" value="redis"> Redis</label>
</fieldset>
```

Questions that really are separate get a <fieldset> each. Then call ask again.
