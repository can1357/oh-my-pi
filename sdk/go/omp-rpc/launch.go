package omprpc

import (
	"os/exec"
	"strings"
)

// LaunchOptions are typed startup flags for `omp --mode rpc`, matching the
// Python client's keyword options. Command builds the server command for
// Start; set its Dir, Env, and Stderr there. Empty fields pass no flag.
//
//	cmd := omprpc.LaunchOptions{SessionID: hostID, NoSkills: true}.Command()
//	client, err := omprpc.Start(ctx, cmd)
type LaunchOptions struct {
	// Executable is the program to run; "omp" when empty.
	Executable string
	// Provider is --provider.
	Provider string
	// Model is --model: a model id or configured role.
	Model string
	// SessionDir is --session-dir: where sessions are stored and looked up.
	SessionDir string
	// Thinking is --thinking.
	Thinking ThinkingLevel
	// AppendSystemPrompt is --append-system-prompt.
	AppendSystemPrompt string
	// ProviderSessionID is --provider-session-id: provider-side session
	// identity, when it should differ from the session id.
	ProviderSessionID string
	// SessionID is --session-id: open the session with this id (a lowercase
	// UUID), or start one under it when none exists.
	SessionID string
	// Tools is --tools, the built-in tools to enable; a non-nil empty slice
	// passes --no-tools.
	Tools []string
	// NoSession is --no-session: keep the session in memory only.
	NoSession bool
	// NoSkills is --no-skills.
	NoSkills bool
	// NoRules is --no-rules.
	NoRules bool
	// Title lets the server title the session; unset passes --no-title, as
	// the Python client does by default.
	Title bool
	// NoUI is --no-ui: extensions run headless and send no dialog requests.
	NoUI bool
	// ExtraArgs follow every flag above.
	ExtraArgs []string
}

// Command returns the server command: Executable with --mode rpc, each flag
// set in o, then ExtraArgs.
func (o LaunchOptions) Command() *exec.Cmd {
	program := o.Executable
	if program == "" {
		program = "omp"
	}
	args := []string{"--mode", "rpc"}
	for _, flag := range []struct{ name, value string }{
		{"--provider", o.Provider},
		{"--model", o.Model},
		{"--append-system-prompt", o.AppendSystemPrompt},
		{"--provider-session-id", o.ProviderSessionID},
		{"--session-id", o.SessionID},
		{"--session-dir", o.SessionDir},
		{"--thinking", string(o.Thinking)},
	} {
		if flag.value != "" {
			args = append(args, flag.name, flag.value)
		}
	}
	switch {
	case o.Tools == nil:
	case len(o.Tools) == 0:
		args = append(args, "--no-tools")
	default:
		args = append(args, "--tools", strings.Join(o.Tools, ","))
	}
	for _, flag := range []struct {
		name string
		on   bool
	}{
		{"--no-session", o.NoSession},
		{"--no-skills", o.NoSkills},
		{"--no-rules", o.NoRules},
		{"--no-title", !o.Title},
		{"--no-ui", o.NoUI},
	} {
		if flag.on {
			args = append(args, flag.name)
		}
	}
	return exec.Command(program, append(args, o.ExtraArgs...)...)
}
