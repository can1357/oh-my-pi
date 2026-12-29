//! `top` builtin, moved from `omp-shell`.

use std::{
	borrow::Cow,
	collections::{HashMap, HashSet},
	ffi::OsString,
	fmt::Write as _,
	future::Future,
	io::{self, Write},
	time::Duration,
};

use clap::Parser;
use tokio::time;

use crate::{
	host::{INTERRUPTED_EXIT_CODE, ProcContext, Process},
	proc_snapshot::{CpuTimes, ProcInfo, process_user_name, sanitize_process_command},
};

#[derive(Clone, Copy, Debug, clap::ValueEnum)]
enum TopSortKey {
	Pid,
	Command,
	#[value(alias = "%cpu")]
	Cpu,
	#[value(alias = "%mem", alias = "memory")]
	Mem,
	#[value(alias = "time+")]
	Time,
}

/// Column keys accepted by macOS-style `-stats` (comma-separated).
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
enum TopStat {
	Pid,
	User,
	Uid,
	#[value(name = "pstate", alias = "state")]
	State,
	#[value(name = "nice", alias = "ni")]
	Nice,
	#[value(name = "th", alias = "threads")]
	Threads,
	#[value(name = "vsize", alias = "virt")]
	Virt,
	#[value(name = "mem", alias = "rsize", alias = "res")]
	Res,
	#[value(alias = "time+")]
	Time,
	#[value(alias = "%cpu")]
	Cpu,
	#[value(name = "%mem", alias = "pmem")]
	PctMem,
	#[value(alias = "comm")]
	Command,
}

/// Column order used when `-stats` is not given.
const DEFAULT_TOP_STATS: &[TopStat] = &[
	TopStat::Pid,
	TopStat::User,
	TopStat::State,
	TopStat::Nice,
	TopStat::Threads,
	TopStat::Virt,
	TopStat::Res,
	TopStat::Time,
	TopStat::Cpu,
	TopStat::PctMem,
	TopStat::Command,
];

impl TopStat {
	fn header(self) -> &'static str {
		match self {
			Self::Pid => "PID",
			Self::User => "USER",
			Self::Uid => "UID",
			Self::State => "S",
			Self::Nice => "NI",
			Self::Threads => "TH",
			Self::Virt => "VIRT",
			Self::Res => "RES",
			Self::Time => "TIME+",
			Self::Cpu => "%CPU",
			Self::PctMem => "%MEM",
			Self::Command => "COMMAND",
		}
	}

	/// Right-align width; 0 renders as-is (used for the free-form command).
	fn width(self) -> usize {
		match self {
			Self::Pid => 7,
			Self::User | Self::Uid => 8,
			Self::State => 2,
			Self::Nice => 3,
			Self::Threads => 4,
			Self::Virt | Self::Res => 9,
			Self::Time => 10,
			Self::Cpu | Self::PctMem => 4,
			Self::Command => 0,
		}
	}
}

/// Display processes.
#[derive(Parser)]
#[command(name = "top", version, about = "Display processes", disable_help_flag = false)]
pub(crate) struct TopCommand {
	/// Write plain-text snapshots suitable for pipes and files.
	#[arg(short = 'b', long)]
	batch: bool,

	/// Number of snapshots to produce.
	#[cfg(target_os = "macos")]
	#[arg(short = 'l', long = "samples", value_parser = clap::value_parser!(u64).range(1..))]
	iterations: Option<u64>,

	/// Number of snapshots to produce.
	#[cfg(not(target_os = "macos"))]
	#[arg(short = 'n', long = "iterations", value_parser = clap::value_parser!(u64).range(1..))]
	iterations: Option<u64>,

	/// Seconds between snapshots.
	#[cfg(target_os = "macos")]
	#[arg(short = 's', long = "delay", default_value_t = 1.0)]
	delay: f64,

	/// Seconds between snapshots.
	#[cfg(not(target_os = "macos"))]
	#[arg(short = 'd', long = "delay", default_value_t = 3.0)]
	delay: f64,

	/// Maximum number of process rows per snapshot.
	#[cfg(target_os = "macos")]
	#[arg(short = 'n', long = "rows")]
	rows: Option<usize>,

	/// Maximum number of process rows per snapshot.
	#[cfg(not(target_os = "macos"))]
	#[arg(short = 'r', long = "rows")]
	rows: Option<usize>,

	/// Only show these process IDs (may be repeated or comma-separated).
	#[arg(short = 'p', long = "pid", value_delimiter = ',')]
	pids: Vec<i32>,

	/// Only show processes with this numeric real or effective user ID.
	#[arg(short = 'u', long = "user")]
	user: Option<u32>,

	#[arg(short = 'o', long = "sort", value_enum, ignore_case = true)]
	#[cfg_attr(target_os = "macos", arg(default_value_t = TopSortKey::Pid))]
	#[cfg_attr(not(target_os = "macos"), arg(default_value_t = TopSortKey::Cpu))]
	sort: TopSortKey,

	/// Show the complete command line instead of the executable name.
	#[arg(short = 'c', long = "full-command")]
	full_command: bool,

	/// Columns to display, in order (comma-separated, macOS `-stats` style).
	#[arg(long = "stats", value_enum, value_delimiter = ',', ignore_case = true)]
	stats: Vec<TopStat>,
}

#[derive(Clone)]
struct TopProcessRow {
	pid:           i32,
	user:          Option<u32>,
	state:         char,
	cpu_percent:   f64,
	cpu_time:      Option<Duration>,
	virtual_size:  Option<u64>,
	resident_size: Option<u64>,
	threads:       Option<u32>,
	nice:          Option<i32>,
	command:       String,
}

/// Long option names `top` accepts with a macOS-style single dash.
const TOP_LONG_OPTIONS: &[&str] = &[
	"batch",
	"samples",
	"iterations",
	"delay",
	"rows",
	"pid",
	"user",
	"sort",
	"full-command",
	"stats",
	"help",
	"version",
];

/// Rewrites macOS-style single-dash long options (`-pid`, `-stats pid,cpu`)
/// into clap-style `--` options; everything else passes through untouched.
fn normalize_top_flag(arg: OsString) -> OsString {
	let text = arg.to_string_lossy();
	if let Some(rest) = text.strip_prefix('-')
		&& !rest.starts_with('-')
	{
		let name = rest.split('=').next().unwrap_or(rest);
		if name.len() > 1 && TOP_LONG_OPTIONS.contains(&name) {
			let mut out = OsString::from("-");
			out.push(&arg);
			return out;
		}
	}
	arg
}

impl Process for TopCommand {
	fn rewrite_argv(argv: Vec<OsString>) -> Vec<OsString> {
		argv.into_iter().map(normalize_top_flag).collect()
	}

	fn run(&self, context: &ProcContext) -> impl Future<Output = std::io::Result<i32>> + Send {
		let iterations = self.iterations;
		let delay = self.delay;
		let row_limit = self.rows;
		let pids = self.pids.clone();
		let user = self.user;
		let sort = self.sort;
		let full_command = self.full_command;
		let _ = self.batch;
		let stats = if self.stats.is_empty() {
			DEFAULT_TOP_STATS.to_vec()
		} else {
			self.stats.clone()
		};
		async move {
			if !delay.is_finite() || delay < 0.0 || delay > Duration::MAX.as_secs_f64() {
				writeln!(context.stderr(), "top: invalid delay '{delay}'")?;
				return Ok(1);
			}
			if row_limit == Some(0) {
				writeln!(context.stderr(), "top: row count must be greater than zero")?;
				return Ok(1);
			}
			#[cfg(target_os = "windows")]
			if user.is_some() {
				writeln!(context.stderr(), "top: user filtering is unavailable on Windows")?;
				return Ok(2);
			}

			let delay = Duration::from_secs_f64(delay);
			let pid_filter: HashSet<i32> = pids.into_iter().collect();
			let mut previous = HashMap::<i32, (u64, Duration)>::new();
			let mut previous_sample = std::time::Instant::now();
			let mut sample = 0_u64;
			let mut user_names = HashMap::new();
			#[cfg(target_os = "macos")]
			let mut previous_cpu = macos_cpu_ticks();

			loop {
				if context.is_cancelled() {
					return Ok(INTERRUPTED_EXIT_CODE);
				}

				let now = std::time::Instant::now();
				let elapsed = now.duration_since(previous_sample);
				let mut next_previous = HashMap::new();
				let mut rows = Vec::new();

				for process in ProcInfo::all() {
					if !pid_filter.is_empty() && !pid_filter.contains(&process.pid()) {
						continue;
					}
					let real_user = process.real_user_id();
					let effective_user = process.effective_user_id();
					if let Some(wanted) = user
						&& real_user != Some(wanted)
						&& effective_user != Some(wanted)
					{
						continue;
					}

					let start_time = process.start_time();
					let cpu_time = process.cpu_times().map(CpuTimes::total);
					let cpu_percent = cpu_time
						.and_then(|current| {
							previous
								.get(&process.pid())
								.filter(|(previous_start, _)| *previous_start == start_time)
								.map(|(_, old)| current.saturating_sub(*old))
						})
						.map_or(0.0, |delta| {
							if elapsed.is_zero() {
								0.0
							} else {
								100.0 * delta.as_secs_f64() / elapsed.as_secs_f64()
							}
						});
					if let Some(cpu_time) = cpu_time {
						next_previous.insert(process.pid(), (start_time, cpu_time));
					}

					let command = sanitize_process_command(if full_command {
						let args = process.args();
						if args.is_empty() {
							process.command_name()
						} else {
							args.join(" ")
						}
					} else {
						process.command_name()
					});
					rows.push(TopProcessRow {
						pid: process.pid(),
						user: effective_user.or(real_user),
						state: process.state(),
						cpu_percent,
						cpu_time,
						virtual_size: process.virtual_bytes(),
						resident_size: process.resident_bytes(),
						threads: process.thread_count(),
						nice: process.nice(),
						command,
					});
				}

				sort_top_rows(&mut rows, sort);
				let output = render_top_snapshot(
					&rows,
					row_limit,
					sample + 1,
					&stats,
					&mut user_names,
					#[cfg(target_os = "macos")]
					MacosSummary::sample(&mut previous_cpu),
				);
				let write_result = context.stdout().write_all(output.as_bytes());
				let written = match write_result {
					Ok(()) => context.flush_output().await,
					Err(err) => Err(err),
				};
				if let Err(err) = written {
					if err.kind() == io::ErrorKind::BrokenPipe {
						return Ok(crate::host::SIGPIPE_EXIT_CODE);
					}
					return Err(err);
				}

				sample += 1;
				if iterations.is_some_and(|count| sample >= count) {
					return Ok(0);
				}
				previous = next_previous;
				previous_sample = now;

				let sleep = time::sleep(delay);
				tokio::pin!(sleep);
				if let Some(cancel_token) = context.cancel_token() {
					tokio::select! {
						() = &mut sleep => {},
						() = cancel_token.cancelled() => {
							return Ok(INTERRUPTED_EXIT_CODE);
						},
					}
				} else {
					sleep.await;
				}
			}
		}
	}
}

fn sort_top_rows(rows: &mut [TopProcessRow], key: TopSortKey) {
	rows.sort_by(|left, right| {
		let primary = match key {
			TopSortKey::Pid => right.pid.cmp(&left.pid),
			TopSortKey::Command => left.command.cmp(&right.command),
			TopSortKey::Cpu => right.cpu_percent.total_cmp(&left.cpu_percent),
			TopSortKey::Mem => right.resident_size.cmp(&left.resident_size),
			TopSortKey::Time => right.cpu_time.cmp(&left.cpu_time),
		};
		primary.then_with(|| right.pid.cmp(&left.pid))
	});
}

fn top_cell<'a>(
	row: &'a TopProcessRow,
	stat: TopStat,
	user_names: &'a mut HashMap<u32, String>,
) -> Cow<'a, str> {
	match stat {
		TopStat::Pid => row.pid.to_string(),
		TopStat::User => {
			let name = if let Some(uid) = row.user {
				user_names.entry(uid).or_insert_with(|| process_user_name(uid)).as_str()
			} else {
				"?"
			};
			return Cow::Borrowed(name);
		},
		TopStat::Uid => row
			.user
			.map_or_else(|| "?".to_string(), |value| value.to_string()),
		TopStat::State => row.state.to_string(),
		TopStat::Nice => row
			.nice
			.map_or_else(|| "?".to_string(), |value| value.to_string()),
		TopStat::Threads => row
			.threads
			.map_or_else(|| "?".to_string(), |value| value.to_string()),
		TopStat::Virt => row
			.virtual_size
			.map_or_else(|| "?".to_string(), format_top_bytes),
		TopStat::Res => row
			.resident_size
			.map_or_else(|| "?".to_string(), format_top_bytes),
		TopStat::Time => row
			.cpu_time
			.map_or_else(|| "?".to_string(), format_top_time),
		TopStat::Cpu => format!("{:.1}", row.cpu_percent),
		TopStat::PctMem => return Cow::Borrowed("?"),
		TopStat::Command => {
			return Cow::Borrowed(if row.command.is_empty() { "?" } else { &row.command });
		},
	}
	.into()
}

#[cfg(target_os = "macos")]
type MacosCpuTicks = [u32; libc::CPU_STATE_MAX as usize];

#[cfg(target_os = "macos")]
#[allow(deprecated, reason = "libc's Mach bindings avoid a dependency for these two queries")]
fn macos_cpu_ticks() -> Option<MacosCpuTicks> {
	unsafe extern "C" {
		fn mach_port_deallocate(task: libc::mach_port_t, name: libc::mach_port_t)
		-> libc::kern_return_t;
	}

	let mut ticks = MacosCpuTicks::default();
	let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
	// SAFETY: the host port is owned by this call, ticks has the length and
	// alignment required by HOST_CPU_LOAD_INFO, and count is in/out.
	let status = unsafe {
		let host = libc::mach_host_self();
		let result = libc::host_statistics(
			host,
			libc::HOST_CPU_LOAD_INFO,
			ticks.as_mut_ptr().cast(),
			&raw mut count,
		);
		mach_port_deallocate(libc::mach_task_self(), host);
		result
	};
	(status == libc::KERN_SUCCESS && count == libc::HOST_CPU_LOAD_INFO_COUNT).then_some(ticks)
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct MacosSummary {
	load: Option<[f64; 3]>,
	cpu:  Option<[f64; 3]>,
}

#[cfg(target_os = "macos")]
impl MacosSummary {
	fn sample(previous: &mut Option<MacosCpuTicks>) -> Self {
		let mut load = [0.0; 3];
		// SAFETY: load is writable for exactly three doubles.
		let averages = unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
		let cpu = macos_cpu_ticks().and_then(|current| {
			let old = previous.replace(current)?;
			let delta = |state: libc::c_int| {
				let index = state as usize;
				u64::from(current[index].wrapping_sub(old[index]))
			};
			let user = delta(libc::CPU_STATE_USER) + delta(libc::CPU_STATE_NICE);
			let system = delta(libc::CPU_STATE_SYSTEM);
			let idle = delta(libc::CPU_STATE_IDLE);
			let total = user + system + idle;
			(total != 0).then(|| [user, system, idle].map(|ticks| 100.0 * ticks as f64 / total as f64))
		});
		Self { load: (averages == 3).then_some(load), cpu }
	}

	fn write(self, output: &mut String) {
		if let Some([one, five, fifteen]) = self.load {
			let _ = writeln!(output, "Load Avg: {one:.2}, {five:.2}, {fifteen:.2}");
		} else {
			let _ = writeln!(output, "Load Avg: ?, ?, ?");
		}
		if let Some([user, system, idle]) = self.cpu {
			let _ = writeln!(output, "CPU usage: {user:.2}% user, {system:.2}% sys, {idle:.2}% idle");
		} else {
			let _ = writeln!(output, "CPU usage: ?% user, ?% sys, ?% idle");
		}
	}
}

fn render_top_snapshot(
	rows: &[TopProcessRow],
	row_limit: Option<usize>,
	sample: u64,
	stats: &[TopStat],
	user_names: &mut HashMap<u32, String>,
	#[cfg(target_os = "macos")] summary: MacosSummary,
) -> String {
	let mut running = 0_usize;
	let mut sleeping = 0_usize;
	let mut stopped = 0_usize;
	let mut zombie = 0_usize;
	let mut resident = 0_u64;
	let mut virtual_size = 0_u64;
	#[cfg(not(target_os = "macos"))]
	let mut cpu = 0.0;
	for row in rows {
		match row.state {
			'R' => running += 1,
			'S' | 'I' | 'D' => sleeping += 1,
			'T' => stopped += 1,
			'Z' => zombie += 1,
			_ => {},
		}
		resident = resident.saturating_add(row.resident_size.unwrap_or(0));
		virtual_size = virtual_size.saturating_add(row.virtual_size.unwrap_or(0));
		#[cfg(not(target_os = "macos"))]
		{
			cpu += row.cpu_percent;
		}
	}

	let mut output = String::new();
	let _ = writeln!(output, "top - snapshot {sample}");
	#[cfg(target_os = "macos")]
	let _ = writeln!(
		output,
		"Processes: {:>5} total, {:>5} running, {:>5} sleeping, {:>5} stopped, {:>5} zombie",
		rows.len(),
		running,
		sleeping,
		stopped,
		zombie
	);
	#[cfg(not(target_os = "macos"))]
	let _ = writeln!(
		output,
		"Tasks: {:>5} total, {:>5} running, {:>5} sleeping, {:>5} stopped, {:>5} zombie",
		rows.len(),
		running,
		sleeping,
		stopped,
		zombie
	);
	#[cfg(target_os = "macos")]
	summary.write(&mut output);
	#[cfg(not(target_os = "macos"))]
	let _ = writeln!(output, "%Cpu(s): {cpu:>6.1} process");
	let _ = writeln!(
		output,
		"Process memory: {} resident, {} virtual",
		format_top_bytes(resident),
		format_top_bytes(virtual_size)
	);
	let mut line = String::new();
	for (index, stat) in stats.iter().enumerate() {
		if index > 0 {
			line.push(' ');
		}
		let _ = write!(line, "{:>width$}", stat.header(), width = stat.width());
	}
	let _ = writeln!(output, "{line}");

	for row in rows.iter().take(row_limit.unwrap_or(usize::MAX)) {
		line.clear();
		for (index, stat) in stats.iter().enumerate() {
			if index > 0 {
				line.push(' ');
			}
			let _ = write!(line, "{:>width$}", top_cell(row, *stat, user_names), width = stat.width());
		}
		let _ = writeln!(output, "{line}");
	}
	output.push('\n');
	output
}

fn format_top_bytes(bytes: u64) -> String {
	const KIB: f64 = 1024.0;
	const MIB: f64 = KIB * 1024.0;
	const GIB: f64 = MIB * 1024.0;
	let bytes = bytes as f64;
	if bytes >= GIB {
		format!("{:.1}g", bytes / GIB)
	} else if bytes >= MIB {
		format!("{:.1}m", bytes / MIB)
	} else if bytes >= KIB {
		format!("{:.1}k", bytes / KIB)
	} else {
		format!("{bytes:.0}")
	}
}

fn format_top_time(duration: Duration) -> String {
	let total_seconds = duration.as_secs();
	let minutes = total_seconds / 60;
	let seconds = total_seconds % 60;
	let hundredths = duration.subsec_millis() / 10;
	format!("{minutes}:{seconds:02}.{hundredths:02}")
}

#[cfg(test)]
mod tests {
	use super::*;

	fn row(
		pid: i32,
		command: &str,
		cpu_percent: f64,
		resident_size: u64,
		cpu_time: u64,
	) -> TopProcessRow {
		TopProcessRow {
			pid,
			user: Some(501),
			state: 'S',
			cpu_percent,
			cpu_time: Some(Duration::from_secs(cpu_time)),
			virtual_size: Some(2048),
			resident_size: Some(resident_size),
			threads: Some(2),
			nice: Some(0),
			command: command.to_string(),
		}
	}

	fn sorted_pids(key: TopSortKey) -> Vec<i32> {
		let mut rows = vec![
			row(1, "zeta", 20.0, 300, 2),
			row(3, "alpha", 10.0, 200, 3),
			row(2, "alpha", 30.0, 100, 1),
		];
		sort_top_rows(&mut rows, key);
		rows.into_iter().map(|row| row.pid).collect()
	}

	#[test]
	fn formats_byte_units() {
		assert_eq!(format_top_bytes(999), "999");
		assert_eq!(format_top_bytes(1536), "1.5k");
		assert_eq!(format_top_bytes(2 * 1024 * 1024), "2.0m");
		assert_eq!(format_top_bytes(3 * 1024 * 1024 * 1024), "3.0g");
	}

	#[test]
	fn formats_cpu_time() {
		assert_eq!(format_top_time(Duration::from_millis(62_349)), "1:02.34");
		assert_eq!(format_top_time(Duration::from_secs(3_600)), "60:00.00");
	}

	#[test]
	fn sorts_rows_by_each_key() {
		assert_eq!(sorted_pids(TopSortKey::Pid), vec![3, 2, 1]);
		assert_eq!(sorted_pids(TopSortKey::Command), vec![3, 2, 1]);
		assert_eq!(sorted_pids(TopSortKey::Cpu), vec![2, 1, 3]);
		assert_eq!(sorted_pids(TopSortKey::Mem), vec![1, 3, 2]);
		assert_eq!(sorted_pids(TopSortKey::Time), vec![3, 1, 2]);
	}

	#[test]
	fn snapshot_honors_row_limit() {
		let rows = vec![
			row(3, "visible-three", 0.0, 0, 0),
			row(2, "visible-two", 0.0, 0, 0),
			row(1, "hidden-one", 0.0, 0, 0),
		];
		let output = render_top_snapshot(
			&rows,
			Some(2),
			7,
			DEFAULT_TOP_STATS,
			&mut HashMap::new(),
			#[cfg(target_os = "macos")]
			MacosSummary::default(),
		);
		assert!(output.contains("top - snapshot 7"));
		assert!(output.contains("visible-three"));
		assert!(output.contains("visible-two"));
		assert!(!output.contains("hidden-one"));
	}

	#[cfg(target_os = "macos")]
	#[tokio::test]
	async fn macos_logging_shows_host_load_cpu_split_and_user_names() {
		use crate::proc_snapshot::process_test_output;

		let output = process_test_output(&[
			"top", "-l", "2", "-n", "1", "-pid", "1", "-stats", "pid,user,uid",
		])
		.await;
		let mut loads = output.lines().filter_map(|line| line.strip_prefix("Load Avg: "));
		for _ in 0..2 {
			let values: Vec<_> = loads.next().expect("load averages").split(", ").collect();
			assert_eq!(values.len(), 3, "{output}");
			for value in values {
				assert!(value.parse::<f64>().is_ok_and(|load| load.is_finite() && load >= 0.0));
			}
		}
		assert!(loads.next().is_none());

		let mut cpu = output.lines().filter_map(|line| line.strip_prefix("CPU usage: "));
		assert!(cpu.next().is_some(), "{output}");
		let parts: Vec<_> = cpu.next().expect("second CPU sample").split(", ").collect();
		assert_eq!(parts.len(), 3, "{output}");
		let percentages = parts.iter().zip(["% user", "% sys", "% idle"]).map(|(part, suffix)| {
			let percent: f64 = part
				.strip_suffix(suffix)
				.expect("CPU field label")
				.parse()
				.unwrap_or_else(|err| panic!("invalid host CPU percentage: {err}\n{output}"));
			assert!((0.0..=100.0).contains(&percent), "{output}");
			percent
		});
		assert!((percentages.sum::<f64>() - 100.0).abs() < 0.02, "{output}");
		assert!(cpu.next().is_none());
		assert!(!output.contains("%Cpu(s)"), "{output}");

		let owners: Vec<_> = output
			.lines()
			.filter_map(|line| {
				let fields: Vec<_> = line.split_whitespace().collect();
				(fields.first() == Some(&"1")).then_some(fields)
			})
			.collect();
		assert_eq!(owners, [["1", "root", "0"], ["1", "root", "0"]], "{output}");
	}

	#[test]
	fn parses_macos_single_dash_long_options() {
		use clap::Parser as _;

		use crate::host::Process as _;
		let argv = TopCommand::rewrite_argv(
			["top", "-pid", "56943,101", "-stats", "pid,cpu,th,mem,pstate"]
				.into_iter()
				.map(OsString::from)
				.collect(),
		);
		let cmd = TopCommand::try_parse_from(argv).expect("macOS-style flags must parse");
		assert_eq!(cmd.pids, vec![56943, 101]);
		assert_eq!(cmd.stats, vec![
			TopStat::Pid,
			TopStat::Cpu,
			TopStat::Threads,
			TopStat::Res,
			TopStat::State
		]);
	}

	#[test]
	fn snapshot_renders_selected_stats_in_order() {
		let rows = vec![row(42, "worker", 12.3, 4096, 61)];
		let output = render_top_snapshot(
			&rows,
			None,
			1,
			&[TopStat::Pid, TopStat::Cpu, TopStat::Threads, TopStat::Res, TopStat::State],
			&mut HashMap::new(),
			#[cfg(target_os = "macos")]
			MacosSummary::default(),
		);
		let header = output
			.lines()
			.find(|line| line.contains("PID"))
			.expect("header line");
		assert_eq!(header.split_whitespace().collect::<Vec<_>>(), vec![
			"PID", "%CPU", "TH", "RES", "S"
		]);
		let row_line = output
			.lines()
			.find(|line| line.split_whitespace().next() == Some("42"))
			.expect("process row");
		assert_eq!(row_line.split_whitespace().collect::<Vec<_>>(), vec![
			"42", "12.3", "2", "4.0k", "S"
		]);
		assert!(!output.contains("worker"));
	}
}
