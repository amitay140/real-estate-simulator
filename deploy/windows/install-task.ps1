<#
.SYNOPSIS
Registers Windows Scheduled Tasks for running the Real Estate Simulator server
at boot (before interactive login) and backing up data/simulator.db daily.

.EXAMPLE
Run in an elevated (Administrator) PowerShell prompt:
  powershell -ExecutionPolicy Bypass -File .\deploy\windows\install-task.ps1
#>
param(
  [string]$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [switch]$RunAsCurrentUser
)

$ErrorActionPreference = 'Stop'

$NodeCmd = Get-Command node -ErrorAction Stop
$NodeExe = $NodeCmd.Source
$ResolvedRepo = (Resolve-Path $RepoDir).Path

if (-not (Test-Path (Join-Path $ResolvedRepo 'scripts\start-supervised.js'))) {
  throw "Could not find scripts\start-supervised.js inside $ResolvedRepo"
}

$EnvFile = Join-Path $ResolvedRepo '.env'
if (-not (Test-Path $EnvFile)) {
  Write-Warning "No .env file found at $EnvFile. Copy .env.example to .env and configure GEMINI_API_KEY + RE_SIM_ALLOWED_ORIGINS before starting."
}

$Principal = if ($RunAsCurrentUser) {
  $CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType S4U -RunLevel Highest
} else {
  New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
}

$ServerAction = New-ScheduledTaskAction `
  -Execute $NodeExe `
  -Argument '--disable-warning=ExperimentalWarning scripts\start-supervised.js' `
  -WorkingDirectory $ResolvedRepo

$ServerTrigger = New-ScheduledTaskTrigger -AtStartup
$ServerSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Days 0) `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName 'RealEstateSimulatorServer' `
  -Action $ServerAction `
  -Trigger $ServerTrigger `
  -Settings $ServerSettings `
  -Principal $Principal `
  -Description 'Runs RE / EQUITY simulator server at startup via scripts/start-supervised.js' `
  -Force | Out-Null

$BackupAction = New-ScheduledTaskAction `
  -Execute $NodeExe `
  -Argument '--disable-warning=ExperimentalWarning scripts\backup-db.js' `
  -WorkingDirectory $ResolvedRepo

$BackupTrigger = New-ScheduledTaskTrigger -Daily -At '04:15AM'
$BackupSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable

Register-ScheduledTask `
  -TaskName 'RealEstateSimulatorBackup' `
  -Action $BackupAction `
  -Trigger $BackupTrigger `
  -Settings $BackupSettings `
  -Principal $Principal `
  -Description 'Daily WAL-safe VACUUM INTO backup of data/simulator.db' `
  -Force | Out-Null

Start-ScheduledTask -TaskName 'RealEstateSimulatorServer'

Write-Host "Registered and started 'RealEstateSimulatorServer' and scheduled daily 'RealEstateSimulatorBackup'."
Write-Host "Verify server health at: http://127.0.0.1:8787/api/health"
