param(
	[Parameter(Mandatory = $true)]
	[string]$ScriptPath,
	[Parameter(Mandatory = $true)]
	[string]$MetadataPath,
	[string]$PreludePath
)

$utf8 = [System.Text.UTF8Encoding]::new($false)
try { [Console]::InputEncoding = $utf8 } catch {}
try { [Console]::OutputEncoding = $utf8 } catch {}
$OutputEncoding = $utf8
if ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1) {
	$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
}
if ([Console]::IsOutputRedirected) {
	# A redirected capture has no actual console, so clearing must do nothing.
	function global:Clear-Host {}
}

$initialLocation = $ExecutionContext.SessionState.Path.CurrentLocation.Path
$scriptText = [System.IO.File]::ReadAllText($ScriptPath, $utf8)

$completedNormally = $false

try {
	if (-not [string]::IsNullOrEmpty($PreludePath)) {
		$preludeText = [IO.File]::ReadAllText($PreludePath, $utf8)
		$preludeScriptBlock = [System.Management.Automation.ScriptBlock]::Create($preludeText)
		. $preludeScriptBlock
	}
	$scriptBlock = [System.Management.Automation.ScriptBlock]::Create($scriptText)
	& $scriptBlock
	$scriptSuccessAfterScript = [bool]$?
	$completedNormally = $true
} finally {
	# Capture the engine state before any bootstrap bookkeeping can replace it.
	$scriptSuccess = [bool]$?
	if ($completedNormally) {
		$scriptSuccess = $scriptSuccessAfterScript
	}
	$scriptLastExitCode = $global:LASTEXITCODE
	$finalLocation = $ExecutionContext.SessionState.Path.CurrentLocation.Path

	if ($null -ne $scriptLastExitCode -and $scriptLastExitCode -ne 0) {
		$scriptSuccess = $false
	}

	$ompBootstrapEdition = 'Desktop'
	if ($PSVersionTable.PSEdition) {
		$ompBootstrapEdition = [string]$PSVersionTable.PSEdition
	}

	$metadata = [ordered]@{
		protocolVersion = 1
		initialWorkingDir = $initialLocation
		finalWorkingDir = $finalLocation
		movedCwd = -not [string]::Equals($initialLocation, $finalLocation, [System.StringComparison]::OrdinalIgnoreCase)
		lastExitCode = $scriptLastExitCode
		success = $scriptSuccess
		completedNormally = $completedNormally
		errorCount = $Error.Count
		psVersion = $PSVersionTable.PSVersion.ToString()
		psEdition = $ompBootstrapEdition
	}
	$json = Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject $metadata -Compress
	[System.IO.File]::WriteAllText($MetadataPath, $json, $utf8)
}
