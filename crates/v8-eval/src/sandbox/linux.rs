//! Linux Landlock ABI v6 (pre-init) and multi-thread `seccompiler` seccomp-bpf
//! syscall allowlist (post-init) confinement.

use landlock::{ABI, Access, AccessFs, AccessNet, Ruleset, RulesetAttr, RulesetStatus, Scope};

/// Apply thread-inherited Linux Landlock + `PR_SET_NO_NEW_PRIVS` confinement
/// BEFORE V8 platform threads or the stdin reader thread are spawned so every
/// thread in the process inherits the ruleset.
pub fn apply_pre_init_sandbox() -> Result<(), String> {
	// Set `PR_SET_NO_NEW_PRIVS` unconditionally via `rustix` (`landlock` only
	// sets it when Landlock is supported, whereas seccomp-bpf below requires
	// `NO_NEW_PRIVS` even on kernels without Landlock).
	rustix::thread::set_no_new_privs(true)
		.map_err(|err| format!("prctl(PR_SET_NO_NEW_PRIVS) failed ({err})"))?;
	let abi = ABI::V6;
	match Ruleset::default()
		.handle_access(AccessFs::from_all(abi))
		.and_then(|r| r.handle_access(AccessNet::from_all(abi)))
		.and_then(|r| r.scope(Scope::from_all(abi)))
		.and_then(|r| r.create())
		.and_then(|r| r.restrict_self())
	{
		Ok(status) => {
			if matches!(status.ruleset, RulesetStatus::NotEnforced) {
				eprintln!("omp-v8-eval: note: Landlock not enforced by kernel; relying on seccomp-bpf");
			}
		},
		Err(err) => {
			eprintln!("omp-v8-eval: note: Landlock unavailable ({err}); relying on seccomp-bpf");
		},
	}
	Ok(())
}

pub fn apply_os_sandbox() -> Result<(), String> {
	super::unix::apply_rlimits();
	apply_linux_seccomp()
}

fn apply_linux_seccomp() -> Result<(), String> {
	#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
	{
		use std::collections::BTreeMap;

		use seccompiler::{
			BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition,
			SeccompFilter, SeccompRule, TargetArch, apply_filter_all_threads,
		};

		#[cfg(target_arch = "x86_64")]
		let arch = TargetArch::x86_64;
		#[cfg(target_arch = "aarch64")]
		let arch = TargetArch::aarch64;

		const CLONE_THREAD_FLAG: u64 = libc::CLONE_THREAD as u64;
		const CLONE_DISALLOWED_NS_FLAGS: u64 = (libc::CLONE_NEWNS
			| libc::CLONE_NEWUTS
			| libc::CLONE_NEWIPC
			| libc::CLONE_NEWUSER
			| libc::CLONE_NEWPID
			| libc::CLONE_NEWNET
			| libc::CLONE_NEWCGROUP) as u64;
		const SYS_FUTEX_WAITV: libc::c_long = 449;

		// Post-init steady-state syscall allowlist installed across ALL threads
		// via `SECCOMP_FILTER_FLAG_TSYNC` (`apply_filter_all_threads`). Blocks
		// all filesystem path operations (statx/newfstatat/faccessat*), sockets,
		// IPC, mounts, exec/fork, io_uring, bpf, ptrace, x32 ABI syscalls, and
		// unknown future syscalls even on kernels where Landlock is unavailable.
		let unconditional_allowed: &[libc::c_long] = &[
			libc::SYS_read,
			libc::SYS_write,
			libc::SYS_writev,
			libc::SYS_close,
			libc::SYS_fstat,
			libc::SYS_lseek,
			libc::SYS_ppoll,
			libc::SYS_epoll_pwait,
			#[cfg(target_arch = "x86_64")]
			libc::SYS_poll,
			#[cfg(target_arch = "x86_64")]
			libc::SYS_epoll_wait,
			libc::SYS_brk,
			libc::SYS_mmap,
			libc::SYS_munmap,
			libc::SYS_mremap,
			libc::SYS_mprotect,
			libc::SYS_madvise,
			libc::SYS_pkey_mprotect,
			libc::SYS_pkey_alloc,
			libc::SYS_pkey_free,
			libc::SYS_futex,
			SYS_FUTEX_WAITV,
			libc::SYS_set_robust_list,
			libc::SYS_get_robust_list,
			libc::SYS_rseq,
			libc::SYS_rt_sigaction,
			libc::SYS_rt_sigprocmask,
			libc::SYS_rt_sigreturn,
			libc::SYS_sigaltstack,
			libc::SYS_sched_yield,
			libc::SYS_sched_getaffinity,
			libc::SYS_clock_gettime,
			libc::SYS_clock_getres,
			libc::SYS_clock_nanosleep,
			libc::SYS_nanosleep,
			libc::SYS_gettimeofday,
			libc::SYS_getrandom,
			libc::SYS_getpid,
			libc::SYS_gettid,
			libc::SYS_getuid,
			libc::SYS_geteuid,
			libc::SYS_getgid,
			libc::SYS_getegid,
			libc::SYS_exit,
			libc::SYS_exit_group,
			libc::SYS_restart_syscall,
			// Permitted in the base allowlist so the companion `clone3 -> ENOSYS`
			// filter below determines its exact errno (`min(Allow, Errno(ENOSYS))`
			// = `Errno(ENOSYS)`), allowing glibc >= 2.34 `pthread_create` to fall
			// back cleanly to `clone`.
			libc::SYS_clone3,
		];

		let mut rules: BTreeMap<i64, Vec<SeccompRule>> = unconditional_allowed
			.iter()
			.map(|&nr| (nr, Vec::new()))
			.collect();

		// Guard `clone(flags, ...)`: require `CLONE_THREAD` (intra-process
		// thread) and forbid all `CLONE_NEW*` namespace flags so `fork`/`unshare`
		// cannot be emulated via `clone`.
		let clone_cond = SeccompCondition::new(
			0,
			SeccompCmpArgLen::Dword,
			SeccompCmpOp::MaskedEq(CLONE_THREAD_FLAG | CLONE_DISALLOWED_NS_FLAGS),
			CLONE_THREAD_FLAG,
		)
		.map_err(|err| format!("seccompiler clone condition failed: {err}"))?;
		let clone_rule = SeccompRule::new(vec![clone_cond])
			.map_err(|err| format!("seccompiler clone rule failed: {err}"))?;
		rules.insert(libc::SYS_clone, vec![clone_rule]);

		let allowlist_prog: BpfProgram = SeccompFilter::new(
			rules,
			SeccompAction::Errno(libc::EPERM as u32),
			SeccompAction::Allow,
			arch,
		)
		.and_then(BpfProgram::try_from)
		.map_err(|err| format!("seccompiler allowlist compilation failed: {err}"))?;

		let clone3_enosys_prog: BpfProgram = SeccompFilter::new(
			BTreeMap::from([(libc::SYS_clone3, Vec::new())]),
			SeccompAction::Allow,
			SeccompAction::Errno(libc::ENOSYS as u32),
			arch,
		)
		.and_then(BpfProgram::try_from)
		.map_err(|err| format!("seccompiler clone3 filter compilation failed: {err}"))?;

		apply_filter_all_threads(&allowlist_prog)
			.map_err(|err| format!("seccomp-bpf allowlist TSYNC failed: {err}"))?;
		apply_filter_all_threads(&clone3_enosys_prog)
			.map_err(|err| format!("seccomp-bpf clone3 TSYNC failed: {err}"))?;
		Ok(())
	}
	#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
	{
		Err("seccomp-bpf filter is not supported on this Linux architecture".to_string())
	}
}
