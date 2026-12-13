# Isolated installer fixture. It never downloads or installs software and never
# writes persistent user state: bun is a temporary shim and USERPROFILE points
# at the temporary fixture only for the duration of each install run.

$ErrorActionPreference = "Stop"

$script:RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$script:InstallerPath = Join-Path $script:RepoRoot "scripts\install.ps1"

if (-not (Test-Path -LiteralPath $script:InstallerPath -PathType Leaf)) {
    throw "Installer not found: $script:InstallerPath"
}

$hostEdition = $PSVersionTable.PSEdition
if (-not $hostEdition) {
    $hostEdition = "Desktop"
}
$hostVersion = $PSVersionTable.PSVersion.ToString()
Write-Host "Installer fixture host: $hostEdition $hostVersion"

$tokens = $null
$parseErrors = $null
[System.Management.Automation.Language.Parser]::ParseFile($script:InstallerPath, [ref]$tokens, [ref]$parseErrors) | Out-Null
if ($parseErrors -and $parseErrors.Count -gt 0) {
    $messages = @($parseErrors | ForEach-Object { "$($_.Extent.StartLineNumber):$($_.Extent.StartColumnNumber): $($_.Message)" })
    throw "Installer failed to parse under ${hostEdition} ${hostVersion}:`n$($messages -join "`n")"
}
Write-Host "Installer parse passed under $hostEdition $hostVersion"

function Assert-Condition {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) {
        throw $Message
    }
}

function New-FakeBunShim {
    param([string]$Directory)

    New-Item -ItemType Directory -Force -Path $Directory | Out-Null
    $shimPath = Join-Path $Directory "bun.cmd"
    $shim = @'
@echo off
setlocal
(echo %*)>>"%OMP_INSTALLER_FAKE_BUN_LOG%"
if "%~1"=="--version" if "%~2"=="" (
    echo 1.4.5
    exit /b 0
)
if "%~1"=="install" if "%~2"=="-g" if "%~3"=="@oh-my-pi/pi-coding-agent" if "%~4"=="" (
    exit /b 0
)
echo unexpected fake bun invocation: %* 1>&2
exit /b 42
'@
    $shim = $shim -replace "`n", "`r`n"
    [System.IO.File]::WriteAllText($shimPath, $shim, [System.Text.Encoding]::ASCII)
}

function Invoke-InstallerSourceSmoke {
    param([string]$ProfileDir, [string]$LogPath, [string]$ShimDir)

    $previousUserProfile = $env:USERPROFILE
    $previousPath = $env:Path
    $previousLogEnv = $env:OMP_INSTALLER_FAKE_BUN_LOG
    $env:USERPROFILE = $ProfileDir
    $env:Path = "$ShimDir;$previousPath"
    $env:OMP_INSTALLER_FAKE_BUN_LOG = $LogPath
    try {
        $output = & {
            . $script:InstallerPath -Source
        } 6>&1 | Out-String
    } finally {
        $env:USERPROFILE = $previousUserProfile
        $env:Path = $previousPath
        if ($null -eq $previousLogEnv) {
            Remove-Item -LiteralPath "Env:\OMP_INSTALLER_FAKE_BUN_LOG" -ErrorAction SilentlyContinue
        } else {
            $env:OMP_INSTALLER_FAKE_BUN_LOG = $previousLogEnv
        }
    }
    return $output
}

function Assert-InstallerOutput {
    param([string]$Output)
    Assert-Condition ($Output.Contains("auto-detects native PowerShell")) "Installer did not announce native PowerShell auto-detection"
    Assert-Condition ($Output.Contains("does not write shellPath")) "Installer did not announce that shellPath is not written"
}

function Assert-FakeBunInstall {
    param([string]$LogPath)
    Assert-Condition (Test-Path -LiteralPath $LogPath -PathType Leaf) "The fake bun did not record the source install"
    $log = [System.IO.File]::ReadAllText($LogPath)
    Assert-Condition ($log.Contains("install -g @oh-my-pi/pi-coding-agent")) "The installer did not request the expected source package install. Fake bun log:`n$log"
}

function Get-SettingsPath {
    param([string]$ProfileDir)
    return Join-Path $ProfileDir ".omp\agent\settings.json"
}

function Assert-NoAutomaticShellSettings {
    param([string]$ProfileDir)
    $settingsPath = Get-SettingsPath $ProfileDir
    if (-not (Test-Path -LiteralPath $settingsPath -PathType Leaf)) {
        return
    }

    $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    foreach ($name in @("shellPath", "shell.default")) {
        if ($null -ne $settings.PSObject.Properties[$name]) {
            throw "Installer wrote automatic shell setting $name to $settingsPath"
        }
    }
}

function Write-SettingsFile {
    param([string]$ProfileDir, [string]$Content)
    $settingsDir = Split-Path -Parent (Get-SettingsPath $ProfileDir)
    New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
    [System.IO.File]::WriteAllText((Get-SettingsPath $ProfileDir), $Content)
}

function Assert-FileTextUnchanged {
    param([string]$Path, [string]$Expected)
    Assert-Condition (Test-Path -LiteralPath $Path -PathType Leaf) "Expected fixture file is missing: $Path"
    $actual = [System.IO.File]::ReadAllText($Path)
    Assert-Condition ($actual -ceq $Expected) "Installer changed user-persisted shell settings in $Path`nExpected: $Expected`nActual: $actual"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("omp-installer-fixture-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $fixtureRoot | Out-Null
$persistentUserPathBefore = [System.Environment]::GetEnvironmentVariable("Path", "User")

try {
    $shimDir = Join-Path $fixtureRoot "fake-bun"
    New-FakeBunShim $shimDir

    $freshProfile = Join-Path $fixtureRoot "fresh-profile"
    New-Item -ItemType Directory -Force -Path $freshProfile | Out-Null
    $freshLog = Join-Path $fixtureRoot "fresh-bun.log"
    $freshOutput = Invoke-InstallerSourceSmoke -ProfileDir $freshProfile -LogPath $freshLog -ShimDir $shimDir
    Assert-InstallerOutput $freshOutput
    Assert-FakeBunInstall $freshLog
    Assert-NoAutomaticShellSettings $freshProfile

    $backendProfile = Join-Path $fixtureRoot "backend-profile"
    New-Item -ItemType Directory -Force -Path $backendProfile | Out-Null
    $backendSettings = '{"shell.default":"bash","setupVersion":1}'
    Write-SettingsFile -ProfileDir $backendProfile -Content $backendSettings
    $backendLog = Join-Path $fixtureRoot "backend-bun.log"
    $backendOutput = Invoke-InstallerSourceSmoke -ProfileDir $backendProfile -LogPath $backendLog -ShimDir $shimDir
    Assert-InstallerOutput $backendOutput
    Assert-FakeBunInstall $backendLog
    Assert-FileTextUnchanged -Path (Get-SettingsPath $backendProfile) -Expected $backendSettings

    $shellPathProfile = Join-Path $fixtureRoot "shellpath-profile"
    New-Item -ItemType Directory -Force -Path $shellPathProfile | Out-Null
    $shellPathSettings = '{"shellPath":"C:\\custom\\shell.exe","shell.default":"configured"}'
    Write-SettingsFile -ProfileDir $shellPathProfile -Content $shellPathSettings
    $shellPathLog = Join-Path $fixtureRoot "shellpath-bun.log"
    $shellPathOutput = Invoke-InstallerSourceSmoke -ProfileDir $shellPathProfile -LogPath $shellPathLog -ShimDir $shimDir
    Assert-InstallerOutput $shellPathOutput
    Assert-FakeBunInstall $shellPathLog
    Assert-FileTextUnchanged -Path (Get-SettingsPath $shellPathProfile) -Expected $shellPathSettings

    $persistentUserPathAfter = [System.Environment]::GetEnvironmentVariable("Path", "User")
    Assert-Condition ($persistentUserPathAfter -ceq $persistentUserPathBefore) "Installer fixture changed the persistent user PATH"

    Write-Host "Installer fixture passed under $hostEdition $hostVersion"
} finally {
    Remove-Item -LiteralPath $fixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
}
