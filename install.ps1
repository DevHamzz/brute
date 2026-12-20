<#
  BRUTE installer for Windows 10/11.
  Run in PowerShell from this folder:   powershell -ExecutionPolicy Bypass -File .\install.ps1

  What it does (it asks before each optional step):
    1. Installs Node.js LTS with winget if Node 20+ is missing
    2. Runs npm install
    3. Writes your settings to %USERPROFILE%\.brute\.env (key is typed hidden)
    4. Creates a "brute" command so you can type  brute  in any folder
    5. Optionally starts the background daemon (phone control + schedules) at Windows login
  Undo everything with .\uninstall.ps1
#>
$ErrorActionPreference = "Stop"
$Repo   = Split-Path -Parent $MyInvocation.MyCommand.Path
$Home_  = Join-Path $env:USERPROFILE ".brute"
$BinDir = Join-Path $Home_ "bin"
$EnvFile = Join-Path $Home_ ".env"

function Say($m)  { Write-Host "[BRUTE] $m" -ForegroundColor Yellow }
function Ok($m)   { Write-Host "   ok  $m" -ForegroundColor Green }
function Warn($m) { Write-Host "   !!  $m" -ForegroundColor Red }
function Ask($q, $default = "y") {
  $suffix = if ($default -eq "y") { "[Y/n]" } else { "[y/N]" }
  $a = Read-Host "$q $suffix"
  if ([string]::IsNullOrWhiteSpace($a)) { $a = $default }
  return $a.Trim().ToLower().StartsWith("y")
}

# ---- 1. Node.js ----
function NodeMajor {
  try { return [int]((node -v) -replace "^v(\d+).*", '$1') } catch { return 0 }
}
Say "Checking Node.js..."
if ((NodeMajor) -lt 20) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Warn "Node.js 20+ is missing and winget is not available. Install Node LTS from https://nodejs.org then run this again."
    exit 1
  }
  if (-not (Ask "Node.js 20+ not found. Install Node.js LTS with winget now?")) { exit 1 }
  winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
  # Pick up the new PATH in this window.
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
  if ((NodeMajor) -lt 20) { Warn "Node installed but this window can't see it yet. Close PowerShell, open a new one and run install.ps1 again."; exit 1 }
}
Ok "Node $(node -v)"

# ---- 2. Dependencies ----
Say "Installing dependencies (this takes a minute)..."
Push-Location $Repo
try { npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw "npm install failed" } } finally { Pop-Location }
Ok "Dependencies installed"

# ---- 3. Settings ----
New-Item -ItemType Directory -Force -Path $Home_ | Out-Null
$writeEnv = $true
if (Test-Path $EnvFile) { $writeEnv = Ask "$EnvFile already exists. Replace it?" "n" }
if ($writeEnv) {
  Write-Host ""
  Write-Host "  Pick a FREE provider:  1) Groq   2) Gemini   3) OpenRouter   4) DeepSeek (paid, cheap)"
  $choice = Read-Host "  Number [1]"
  $provider = switch ($choice) { "2" { "gemini" } "3" { "openrouter" } "4" { "deepseek" } default { "groq" } }
  $urls = @{ groq = "https://console.groq.com/keys"; gemini = "https://aistudio.google.com/apikey"; openrouter = "https://openrouter.ai/keys"; deepseek = "https://platform.deepseek.com/api_keys" }
  Write-Host "  Get a free key at $($urls[$provider])"
  $secure = Read-Host "  Paste your API key (hidden)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ([string]::IsNullOrWhiteSpace($key)) { Warn "No key entered. Edit $EnvFile later."; $key = "paste-your-key-here" }
  $lines = @("PROVIDER=$provider", "API_KEY=$key")
  $budget = Read-Host "  Daily token budget for a warning before your free limit (blank = none)"
  if ($budget -match "^\d+$") { $lines += "DAILY_TOKEN_BUDGET=$budget" }
  $tg = Read-Host "  Telegram bot token from @BotFather (blank = skip)"
  if (-not [string]::IsNullOrWhiteSpace($tg)) { $lines += "TELEGRAM_BOT_TOKEN=$($tg.Trim())" }
  # UTF-8 without BOM so dotenv reads the first line correctly.
  [IO.File]::WriteAllText($EnvFile, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding($false)))
  # Only you should read the file that holds your key.
  try { icacls $EnvFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null } catch {}
  Ok "Saved $EnvFile"
}

# ---- 4. 'brute' command ----
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$tsx = Join-Path $Repo "node_modules\.bin\tsx.cmd"
$entry = Join-Path $Repo "src\index.tsx"
# The launcher does not cd, so BRUTE works on whatever folder you are in.
$cmd = "@echo off`r`n`"$tsx`" `"$entry`" %*`r`n"
[IO.File]::WriteAllText((Join-Path $BinDir "brute.cmd"), $cmd, (New-Object Text.ASCIIEncoding))
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (($userPath -split ";") -notcontains $BinDir) {
  if (Ask "Add $BinDir to your PATH so you can type 'brute' anywhere?") {
    [Environment]::SetEnvironmentVariable("Path", ($userPath.TrimEnd(";") + ";" + $BinDir), "User")
    Ok "PATH updated (open a NEW terminal for it to take effect)"
  }
}
Ok "Launcher: $BinDir\brute.cmd"

# ---- 4b. ffmpeg (optional): needed for /talk (voice conversation) and for real voice-note replies ----
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Ask "Install ffmpeg (needed for hands-free voice chat with /talk and voice-note replies)?" "n")) {
    winget install --id Gyan.FFmpeg -e --accept-package-agreements --accept-source-agreements
    Say "ffmpeg installed. Open a NEW terminal for it to be found."
  }
} else { Ok "ffmpeg found" }

# ---- 5. Daemon at login ----
$startup = [Environment]::GetFolderPath("Startup")
$lnk = Join-Path $startup "BRUTE daemon.lnk"
if (Ask "Run the BRUTE background daemon at login (phone control and schedules work with the terminal closed)?" "n") {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($lnk)
  $s.TargetPath = $tsx
  $s.Arguments = "`"$entry`" daemon"
  $s.WorkingDirectory = $Repo
  $s.WindowStyle = 7   # minimised
  $s.Save()
  Ok "Startup shortcut created: $lnk"
} elseif (Test-Path $lnk) {
  Say "A daemon shortcut already exists at $lnk (uninstall.ps1 removes it)."
}

Write-Host ""
Say "Done. Open a new terminal and type:  brute"
Write-Host "   First time with WhatsApp: type /wa and scan the QR code. Phone control: /remote on" -ForegroundColor Gray
Write-Host "   Type /help inside BRUTE for every command." -ForegroundColor Gray
