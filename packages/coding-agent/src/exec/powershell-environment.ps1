# Data-backed environment persistence for one omp PowerShell session.
# The JSONL journal is never evaluated as PowerShell code.

function Get-OmpEnvironmentNameValidationError {
	param([AllowNull()][object]$Name)

	if ($null -eq $Name) { return 'is required' }
	if ($Name -isnot [string]) { return 'must be a string' }
	if ($Name.Length -eq 0) { return 'must not be empty' }
	if ($Name.IndexOf([char]0) -ge 0) { return 'must not contain NUL' }
	if ($Name.StartsWith('=')) { return 'is a reserved drive bookkeeping name' }
	if ([System.Text.RegularExpressions.Regex]::IsMatch($Name, '^[A-Za-z]:$')) {
		return 'is a reserved drive bookkeeping name'
	}
	if ($Name.Contains('=')) { return 'must not contain an equals sign' }

	$upperName = $Name.ToUpperInvariant()
	if (
		$upperName.StartsWith('OMP_POWERSHELL_ENV_', [System.StringComparison]::Ordinal) -or
		$upperName.StartsWith('PI_POWERSHELL_ENV_', [System.StringComparison]::Ordinal)
	) {
		return 'is reserved for session metadata'
	}
	if (@('CLAUDE_ENV_FILE', 'BASH_ENV', 'ENV', 'PSEXECUTIONPOLICYPREFERENCE') -contains $upperName) {
		return 'is an environment policy control'
	}
	return $null
}

function Get-OmpEnvironmentValueValidationError {
	param([AllowNull()][object]$Value)

	if ($null -eq $Value) { return 'is required' }
	if ($Value -isnot [string]) { return 'must be a string' }
	if ($Value.IndexOf([char]0) -ge 0) { return 'must not contain NUL' }
	return $null
}

function Test-OmpEnvironmentSharingViolation {
	param([System.Management.Automation.ErrorRecord]$ErrorRecord)

	$hresult = $ErrorRecord.Exception.HResult
	return ($hresult -eq -2147024864 -or $hresult -eq -2147024863)
}

function Wait-OmpEnvironmentJournalLock {
	param([string]$JournalPath)

	$lockPath = "$JournalPath.lock"
	$deadline = [System.DateTime]::UtcNow.AddSeconds(30)
	for (;;) {
		try {
			return [System.IO.FileStream]::new(
				$lockPath,
				[System.IO.FileMode]::OpenOrCreate,
				[System.IO.FileAccess]::ReadWrite,
				[System.IO.FileShare]::None
			)
		} catch [System.IO.DirectoryNotFoundException] {
			throw 'the session environment journal is unavailable or revoked'
		} catch [System.IO.IOException] {
			if (-not (Test-OmpEnvironmentSharingViolation $_)) { throw }
			if ([System.DateTime]::UtcNow -ge $deadline) {
				throw 'timed out waiting for the session environment journal lock'
			}
			Start-Sleep -Milliseconds 5
		}
	}
}

function Write-OmpEnvironmentJournalRecord {
	param([string]$RecordLine)

	$journalPath = [System.Environment]::GetEnvironmentVariable('OMP_POWERSHELL_ENV_JOURNAL', 'Process')
	if ([string]::IsNullOrEmpty($journalPath)) {
		throw 'the session environment journal control is missing'
	}
	if (-not [System.IO.Path]::IsPathRooted($journalPath)) {
		throw 'the session environment journal path must be absolute'
	}
	# Another publisher may be replacing the journal. Check revocation while holding its lock.
	$lockStream = Wait-OmpEnvironmentJournalLock $journalPath
	$tempPath = $null
	try {
		if (-not [System.IO.File]::Exists($journalPath)) {
			throw 'the session environment journal is unavailable or revoked'
		}

		$journalBytes = [System.IO.File]::ReadAllBytes($journalPath)
		$utf8 = [System.Text.UTF8Encoding]::new($false)
		$recordBytes = $utf8.GetBytes($RecordLine + "`n")
		$directory = [System.IO.Path]::GetDirectoryName($journalPath)
		$tempName = [System.IO.Path]::GetFileName($journalPath) + '.' + [System.Guid]::NewGuid().ToString('N') + '.tmp'
		$tempPath = [System.IO.Path]::Combine($directory, $tempName)

		$out = $null
		try {
			$out = [System.IO.FileStream]::new(
				$tempPath,
				[System.IO.FileMode]::CreateNew,
				[System.IO.FileAccess]::Write,
				[System.IO.FileShare]::None,
				4096,
				[System.IO.FileOptions]::WriteThrough
			)
			if ($journalBytes.Length -gt 0) {
				$out.Write($journalBytes, 0, $journalBytes.Length)
				if ($journalBytes[$journalBytes.Length - 1] -ne 10) {
					$out.WriteByte(10)
				}
			}
			$out.Write($recordBytes, 0, $recordBytes.Length)
			$out.Flush()
		} finally {
			if ($null -ne $out) { $out.Dispose() }
		}

		$publishDeadline = [System.DateTime]::UtcNow.AddSeconds(2)
		for (;;) {
			try {
				[System.IO.File]::Replace($tempPath, $journalPath, [System.Management.Automation.Language.NullString]::Value)
				break
			} catch [System.UnauthorizedAccessException] {
				if ([System.DateTime]::UtcNow -ge $publishDeadline) { throw }
				Start-Sleep -Milliseconds 5
			} catch [System.IO.IOException] {
				if (-not (Test-OmpEnvironmentSharingViolation $_)) { throw }
				if ([System.DateTime]::UtcNow -ge $publishDeadline) { throw }
				Start-Sleep -Milliseconds 5
			}
		}
		$tempPath = $null
	} finally {
		if ($null -ne $tempPath -and [System.IO.File]::Exists($tempPath)) {
			try { [System.IO.File]::Delete($tempPath) } catch { }
		}
		$lockStream.Dispose()
	}
}

function Set-OmpEnvironment {
	[CmdletBinding()]
	param(
		[Parameter(Mandatory = $true)]
		[AllowNull()]
		[object]$Name,

		[Parameter(Mandatory = $true)]
		[AllowNull()]
		[AllowEmptyString()]
		[object]$Value
	)

	$nameError = Get-OmpEnvironmentNameValidationError $Name
	if ($null -ne $nameError) { throw "Set-OmpEnvironment rejected the environment variable name: $nameError" }
	$valueError = Get-OmpEnvironmentValueValidationError $Value
	if ($null -ne $valueError) { throw "Set-OmpEnvironment rejected the environment variable value: $valueError" }

	# Check that this host accepts the process variable before publishing a record.
	$ErrorActionPreference = 'Stop'
	[System.Environment]::SetEnvironmentVariable($Name, $Value, [System.EnvironmentVariableTarget]::Process)
	$line = [ordered]@{ v = 1; op = 'set'; name = $Name; value = $Value } | ConvertTo-Json -Compress
	Write-OmpEnvironmentJournalRecord $line
}

function Remove-OmpEnvironment {
	[CmdletBinding()]
	param(
		[Parameter(Mandatory = $true)]
		[AllowNull()]
		[object]$Name
	)

	$nameError = Get-OmpEnvironmentNameValidationError $Name
	if ($null -ne $nameError) { throw "Remove-OmpEnvironment rejected the environment variable name: $nameError" }

	$ErrorActionPreference = 'Stop'
	[System.Environment]::SetEnvironmentVariable(
		$Name,
		[System.Management.Automation.Language.NullString]::Value,
		[System.EnvironmentVariableTarget]::Process
	)
	$line = [ordered]@{ v = 1; op = 'remove'; name = $Name } | ConvertTo-Json -Compress
	Write-OmpEnvironmentJournalRecord $line
}
