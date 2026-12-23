//! Typed startup flags for `omp --mode rpc`, so a host need not assemble the
//! server's argv by hand.

use std::{
	ffi::OsString,
	path::{Path, PathBuf},
	process::Command as Process,
};

use crate::wire::ThinkingLevel;

/// Startup flags for `omp --mode rpc`, matching the Python client's keyword
/// options. [`LaunchOptions::process`] builds the server command for
/// [`Client::spawn`](crate::Client::spawn); set its working directory and
/// environment there.
///
/// ```ignore
/// let options = LaunchOptions { session_id: Some(host_id), no_skills: true, ..LaunchOptions::default() };
/// let (client, events) = Client::spawn(options.process(), ClientOptions::default())?;
/// ```
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchOptions {
	/// Program to run; `omp` when unset.
	pub executable:           Option<PathBuf>,
	/// `--provider`.
	pub provider:             Option<String>,
	/// `--model`: a model id or configured role.
	pub model:                Option<String>,
	/// `--session-dir`: where sessions are stored and looked up.
	pub session_dir:          Option<PathBuf>,
	/// `--thinking`.
	pub thinking:             Option<ThinkingLevel>,
	/// `--append-system-prompt`.
	pub append_system_prompt: Option<String>,
	/// `--provider-session-id`: provider-side session identity, when it should
	/// differ from the session id.
	pub provider_session_id:  Option<String>,
	/// `--session-id`: open the session with this id (a lowercase UUID), or
	/// start one under it when none exists.
	pub session_id:           Option<String>,
	/// `--tools`: the built-in tools to enable; an empty list passes
	/// `--no-tools`.
	pub tools:                Option<Vec<String>>,
	/// `--no-session`: keep the session in memory only.
	pub no_session:           bool,
	/// `--no-skills`.
	pub no_skills:            bool,
	/// `--no-rules`.
	pub no_rules:             bool,
	/// Let the server title the session; unset passes `--no-title`, as the
	/// Python client does by default.
	pub title:                bool,
	/// `--no-ui`: extensions run headless and send no dialog requests.
	pub no_ui:                bool,
	/// Arguments appended after every flag above.
	pub extra_args:           Vec<OsString>,
}

impl LaunchOptions {
	/// The server command: the executable with `--mode rpc`, each flag set
	/// here, then [`Self::extra_args`].
	pub fn process(&self) -> Process {
		let mut process = Process::new(self.executable.as_deref().unwrap_or(Path::new("omp")));
		process.args(["--mode", "rpc"]);
		let values = [
			("--provider", &self.provider),
			("--model", &self.model),
			("--append-system-prompt", &self.append_system_prompt),
			("--provider-session-id", &self.provider_session_id),
			("--session-id", &self.session_id),
		];
		for (flag, value) in values {
			if let Some(value) = value {
				process.args([flag, value.as_str()]);
			}
		}
		if let Some(dir) = &self.session_dir {
			process.arg("--session-dir").arg(dir);
		}
		if let Some(thinking) = self.thinking {
			process.args(["--thinking", thinking.as_str()]);
		}
		match self.tools.as_deref() {
			Some([]) => {
				process.arg("--no-tools");
			},
			Some(tools) => {
				process.args(["--tools", &tools.join(",")]);
			},
			None => {},
		}
		let switches = [
			("--no-session", self.no_session),
			("--no-skills", self.no_skills),
			("--no-rules", self.no_rules),
			("--no-title", !self.title),
			("--no-ui", self.no_ui),
		];
		process.args(
			switches
				.into_iter()
				.filter_map(|(flag, on)| on.then_some(flag)),
		);
		process.args(&self.extra_args);
		process
	}
}
