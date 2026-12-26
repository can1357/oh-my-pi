package omprpc

import (
	"slices"
	"testing"
)

func TestLaunchOptionsCommand(t *testing.T) {
	for _, tc := range []struct {
		name    string
		options LaunchOptions
		want    []string
	}{
		{
			name: "default runs omp in rpc mode without titles",
			want: []string{"omp", "--mode", "rpc", "--no-title"},
		},
		{
			name: "every flag, then extra args",
			options: LaunchOptions{
				Executable:         "/opt/omp/bin/omp",
				Provider:           "openrouter",
				Model:              "anthropic/claude-sonnet-4.6",
				SessionDir:         "/srv/sessions",
				Thinking:           ThinkingLevelHigh,
				AppendSystemPrompt: "extra instructions",
				ProviderSessionID:  "provider-session-1",
				SessionID:          "019ea530-0000-7000-8000-000000000000",
				Tools:              []string{"read", "edit"},
				NoSession:          true,
				NoSkills:           true,
				NoRules:            true,
				Title:              true,
				NoUI:               true,
				ExtraArgs:          []string{"--foo", "bar"},
			},
			want: []string{
				"/opt/omp/bin/omp", "--mode", "rpc",
				"--provider", "openrouter",
				"--model", "anthropic/claude-sonnet-4.6",
				"--append-system-prompt", "extra instructions",
				"--provider-session-id", "provider-session-1",
				"--session-id", "019ea530-0000-7000-8000-000000000000",
				"--session-dir", "/srv/sessions",
				"--thinking", "high",
				"--tools", "read,edit",
				"--no-session", "--no-skills", "--no-rules", "--no-ui",
				"--foo", "bar",
			},
		},
		{
			name:    "an empty tool list passes --no-tools",
			options: LaunchOptions{Tools: []string{}},
			want:    []string{"omp", "--mode", "rpc", "--no-tools", "--no-title"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Args[0] is the program as given; Path may be resolved through PATH.
			if got := tc.options.Command().Args; !slices.Equal(got, tc.want) {
				t.Fatalf("argv = %q, want %q", got, tc.want)
			}
		})
	}
}
