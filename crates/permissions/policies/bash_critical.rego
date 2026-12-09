# Band 600: critical destructive or privilege-escalating bash patterns (evaluated via
# `omp.internal.pcre_match_any`, which uses cached `fancy_regex` with lookahead/backref).
# Prompts in every mode except yolo; the project layer re-emits only when it disabled
# the operator's yolo.

package omp.permissions.internal

import rego.v1

critical_bash_patterns := [
	"(?i)\\brm[ \\t]+(?:-[^\\s;&|()<>\"'`]+[ \\t]+)*(?:-[a-z]*[rf][a-z]*|--recursive|--force)[ \\t]+(?:(?!#)(?:[^\\s;&|()<>\"'`\\\\]|\\\\[^\\n]|\"[^\"\\\\]*(?:\\\\.[^\"\\\\]*)*\"|'[^']*')+[ \\t]+)*?([\"']?)(?:\\/+(?:\\.\\/+)*(?:(?:Applications|bin|boot|dev|etc|lib(?:32|64|x32)?|opt|proc|root|sbin|sys|usr|var|Library|System|(?:home|Users)(?:\\/+[^/\\s;&|()<>\"'`\\\\]+)?|private(?:\\/+(?:etc|var))?)(?:\\/+\\.)*(?:\\/+\\*?)?|[.*])?|(?:~|\\$(?:HOME|\\{HOME\\}))(?:\\/+\\.)*(?:\\/+\\*?)?)\\1(?=[\"'`]?(?:[\\s;&|()<>]|$))",
	`(?i)\brm\s+(?:-\S+\s+)*--no-preserve-root\b`,
	`(?i)\bsudo\s+rm\b`,
	`(?i)\bchmod\s+-R\s+[0-7]+\s+\/`,
	`\bchmod\s+-R\s+[ugoa+\-=rwxXst,]+\s+\/`,
	`(?i)\bchown\s+-R\s+\S+\s+\/`,
	`(?i):\(\)\s*\{\s*:\s*\|\s*:`,
	`(?i)>\s*\/dev\/sd[a-z]`,
	`(?i)\bmkfs(\.|\b)`,
	`(?i)\bdd\s+if=.+of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)(?:[\s;&|)<>]|$))`,
	`(?i)\bshred\s+\/dev\/`,
	`(?i)\bcryptsetup\b`,
	`(?i)>\s*\/etc\/(?:passwd|shadow|sudoers)\b`,
	`(?i)\btee\s+(?:-a\s+)?\/etc\/(?:passwd|shadow|sudoers)\b`,
	`(?i)\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b`,
	`(?i)(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget|fetch)\b`,
	"(?i)\\beval\\s+[\"'`]?\\$\\(\\s*(?:curl|wget|fetch)\\b|\\beval\\s+`\\s*(?:curl|wget|fetch)\\b",
	`\bkill\s+-9\s+1\b`,
	`(?i)(?:^|[\s;&|(])(?:shutdown|poweroff|reboot|halt)(?:\s|$|[;|&])`,
	`(?i)(?:^|[\s;&|(])init\s+0\b`,
	`(?i)\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s`,
]

is_critical_bash_text(text) if {
	text != ""
	omp.internal.pcre_match_any(critical_bash_patterns, "", text)
}

bash_is_critical if is_critical_bash_text(input.subject.command)

bash_is_critical if {
	not bash_analysis.non_posix
	bash_analysis.valid
	some seg in bash_analysis.restriction_segments
	is_critical_bash_text(seg)
}

bash_is_critical if {
	some seg in bash_analysis.fallback_restriction_segments
	is_critical_bash_text(seg)
}

bash_is_critical if {
	some seg in bash_analysis.extra_restriction_segments
	is_critical_bash_text(seg)
}

builtin_decisions contains {
	"action": "prompt",
	"source": "tool",
	"rule_id": "builtin.bash_critical",
	"priority": 600,
	"tier": input.subject.tier,
	"override": true,
	"reason": "Critical pattern detected",
	"prompt": {"cacheable": false, "options": []},
} if {
	non_yolo_rule_applies
	is_bash_subject
	bash_is_critical
}
