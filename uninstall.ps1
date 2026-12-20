<# Removes what install.ps1 added. Your saved notes, history and settings in %USERPROFILE%\.brute are kept unless you say otherwise. #>
$ErrorActionPreference = "Continue"
$Home_  = Join-Path $env:USERPROFILE ".brute"
$BinDir = Join-Path $Home_ "bin"
$Repo = Split-Path -Parent $MyInvocation.MyCommand.Path

# Stop a running daemon first.
try { Push-Location $Repo; npx tsx src/index.tsx stop 2>$null } catch {} finally { Pop-Location }

$lnk = Join-Path ([Environment]::GetFolderPath("Startup")) "BRUTE daemon.lnk"
if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host "Removed startup shortcut" }

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath) {
  $new = (($userPath -split ";") | Where-Object { $_ -and $_ -ne $BinDir }) -join ";"
  if ($new -ne $userPath) { [Environment]::SetEnvironmentVariable("Path", $new, "User"); Write-Host "Removed $BinDir from PATH" }
}
if (Test-Path $BinDir) { Remove-Item $BinDir -Recurse -Force; Write-Host "Removed launcher" }

$a = Read-Host "Also delete ALL BRUTE data (API key, WhatsApp login, notes, history, undo backups) in $Home_ ? [y/N]"
if ($a.Trim().ToLower().StartsWith("y")) { Remove-Item $Home_ -Recurse -Force; Write-Host "Deleted $Home_" }
Write-Host "Done. You can delete this folder whenever you like."
