{# One line, each newline a value: the layout drops the blank edge lines of a value alone on its line and collapses blank template lines, but the path and content must reach the model unchanged. #}
<file path="{{ path }}">{{ "\n" }}{{ content | wrap("", "\n") }}</file>
