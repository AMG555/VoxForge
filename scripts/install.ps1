# VoxForge Turnkey One-Line Installer for Windows PowerShell
# Usage: irm https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.ps1 | iex

$ErrorActionPreference = "Stop"

$Repo = "AMG555/VoxForge"
$InstallBase = "$env:LOCALAPPDATA\Programs\VoxForge"
$BinDir = "$InstallBase\bin"
$TargetExe = "$BinDir\voxforge.exe"

Write-Host @"
  _    _            ______                 
 | |  | |          |  ____|                
 | |  | | _____  __| |__ ___  _ __ __ _    
 | |  | |/ _ \ \/ /|  __/ _ \| '__/ _` |   
  \ \/ / (_) >  < | | | (_) | | | (_| |   
   \__/ \___/_/\_\|_|  \___/|_|  \__, |   
                                  __/ |   
                                 |___/    
"@ -ForegroundColor Yellow

Write-Host "VoxForge CLI + Browser Studio Installer for Windows" -ForegroundColor White
Write-Host ""

# 1. Architecture check (prebuilt Windows release ships x64 binaries only)
$Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
if ($Arch -ne "X64") {
    Write-Error "Prebuilt Windows releases support x64 only (detected $Arch). Build from source with Rust: cargo install --git https://github.com/$Repo.git voxforge-cli"
    exit 1
}

$BinaryName = "voxforge-windows-x86_64.exe"
Write-Host "Detected Architecture: $Arch" -ForegroundColor Cyan

# 2. Ensure install directory exists
if (-not (Test-Path $BinDir)) {
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
}

# 3. Resolve release download base URL (env override, latest API, or latest alias)
$ReleaseBaseUrl = "https://github.com/$Repo/releases/latest/download"
$ReleaseLabel = "latest"
if ($env:VOXFORGE_VERSION) {
    $RequestedTag = ($env:VOXFORGE_VERSION).Trim()
    if ($RequestedTag -notmatch '^v') { $RequestedTag = "v$RequestedTag" }
    $ReleaseBaseUrl = "https://github.com/$Repo/releases/download/$RequestedTag"
    $ReleaseLabel = $RequestedTag
} else {
    try {
        $ReleaseInfo = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{"User-Agent"="VoxForge-Installer"} -ErrorAction SilentlyContinue
        if ($ReleaseInfo -and $ReleaseInfo.tag_name) {
            $ReleaseBaseUrl = "https://github.com/$Repo/releases/download/$($ReleaseInfo.tag_name)"
            $ReleaseLabel = $ReleaseInfo.tag_name
        }
    } catch {
        # Fall back to GitHub's /releases/latest/download alias
    }
}

$LocalCandidates = @(
    "$PSScriptRoot\..\target\release-small\voxforge.exe",
    "$PSScriptRoot\..\target\release\voxforge.exe",
    "$PSScriptRoot\..\dist\voxforge.exe",
    "$PSScriptRoot\voxforge.exe",
    ".\target\release-small\voxforge.exe",
    ".\target\release\voxforge.exe"
)

$LocalIcoCandidates = @(
    "$PSScriptRoot\..\assets\voxforge.ico",
    "$PSScriptRoot\voxforge.ico",
    ".\assets\voxforge.ico"
)

$FoundLocal = $false
foreach ($Cand in $LocalCandidates) {
    if (Test-Path $Cand) {
        Write-Host "Found local binary at $Cand. Installing directly..." -ForegroundColor Green
        Copy-Item -Path $Cand -Destination $TargetExe -Force
        $FoundLocal = $true
        break
    }
}

if (-not $FoundLocal) {
    $DownloadUrl = "$ReleaseBaseUrl/$BinaryName"
    $ChecksumsUrl = "$ReleaseBaseUrl/checksums.txt"
    $TempExe = "$TargetExe.tmp"
    Write-Host "Downloading VoxForge $ReleaseLabel..." -ForegroundColor Cyan

    try {
        Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempExe -UseBasicParsing

        # Verify SHA-256 against published checksums.txt. Fail closed by default;
        # VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1 is an explicit opt-out for local testing.
        $AllowUnverified = ($env:VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD -eq "1")
        $SumsContent = $null
        try {
            $ChecksumResponse = Invoke-WebRequest -Uri $ChecksumsUrl -UseBasicParsing -ErrorAction Stop
            if ($ChecksumResponse.Content -is [byte[]]) {
                $SumsContent = [System.Text.Encoding]::UTF8.GetString($ChecksumResponse.Content)
            } else {
                $SumsContent = [string]$ChecksumResponse.Content
            }
        } catch {
            if (-not $AllowUnverified) {
                throw "checksums.txt unavailable for verification ($($_.Exception.Message)). Set VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1 to override."
            }
            Write-Warning "checksums.txt unavailable; proceeding without verification (VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1)."
        }
        if ($null -ne $SumsContent) {
            $ExpectedMatch = ($SumsContent -split "`r?`n") | Where-Object { $_ -match "^([0-9a-fA-F]{64})\s+\*?\.?/?$([regex]::Escape($BinaryName))$" } | Select-Object -First 1
            if ($ExpectedMatch -match "^([0-9a-fA-F]{64})\s+") {
                $ExpectedHash = $Matches[1].ToLowerInvariant()
                $ActualHash = (Get-FileHash -Path $TempExe -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($ActualHash -ne $ExpectedHash) {
                    Remove-Item $TempExe -Force -ErrorAction SilentlyContinue
                    throw "SHA-256 checksum mismatch for $BinaryName (expected $ExpectedHash, got $ActualHash)"
                }
                Write-Host "SHA-256 checksum verified: $ActualHash" -ForegroundColor Green
            } elseif ($AllowUnverified) {
                Write-Warning "No checksum entry for $BinaryName in checksums.txt; proceeding (VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1)."
            } else {
                Remove-Item $TempExe -Force -ErrorAction SilentlyContinue
                throw "No checksum entry for $BinaryName in checksums.txt. Set VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1 to override."
            }
        }

        if (Test-Path $TargetExe) {
            $BackupExe = "$TargetExe.old"
            Move-Item -Path $TargetExe -Destination $BackupExe -Force -ErrorAction SilentlyContinue
        }
        Move-Item -Path $TempExe -Destination $TargetExe -Force
        Write-Host "Successfully installed to $TargetExe" -ForegroundColor Green
    } catch {
        Remove-Item $TempExe -Force -ErrorAction SilentlyContinue
        Write-Warning "Direct release download unavailable ($($_.Exception.Message)). Checking for local cargo installation..."
        if (Get-Command cargo -ErrorAction SilentlyContinue) {
            cargo install --git "https://github.com/$Repo.git" voxforge-cli --root $InstallBase
            Write-Host "Successfully built and installed via cargo." -ForegroundColor Green
        } else {
            Write-Error "Failed to download binary and cargo was not found. Please install Rust or check release assets."
            exit 1
        }
    }
}

# 4. Copy icon file alongside exe for reliable shortcut display
$IcoTarget = "$BinDir\voxforge.ico"
foreach ($IcoCand in $LocalIcoCandidates) {
    if (Test-Path $IcoCand) {
        Copy-Item -Path $IcoCand -Destination $IcoTarget -Force
        Write-Host "Icon installed: $IcoTarget" -ForegroundColor Green
        break
    }
}
# Fallback: fetch from GitHub release if not found locally
if (-not (Test-Path $IcoTarget)) {
    try {
        Invoke-WebRequest -Uri "$ReleaseBaseUrl/voxforge.ico" -OutFile $IcoTarget -UseBasicParsing -ErrorAction SilentlyContinue
    } catch { }
}

$IconSource = if (Test-Path $IcoTarget) { "$IcoTarget,0" } else { "$TargetExe,0" }

# 4b. Install license text alongside the binary
$LicenseTarget = "$BinDir\LICENSE"
$LicenseCandidates = @()
if ($PSScriptRoot) {
    $LicenseCandidates += "$PSScriptRoot\..\LICENSE"
    $LicenseCandidates += "$PSScriptRoot\LICENSE"
}
$LicenseCandidates += ".\LICENSE"
$LicenseSource = $null
foreach ($LicenseCand in $LicenseCandidates) {
    if (Test-Path $LicenseCand) {
        $LicenseSource = $LicenseCand
        break
    }
}
if ($LicenseSource) {
    Copy-Item -Path $LicenseSource -Destination $LicenseTarget -Force
} else {
    try {
        Invoke-WebRequest -Uri "$ReleaseBaseUrl/LICENSE" -OutFile $LicenseTarget -UseBasicParsing -ErrorAction Stop
    } catch {
        Write-Warning "Could not install LICENSE text alongside the binary: $($_.Exception.Message)"
    }
}

# 4c. Install third-party notices alongside the binary
$NoticesTarget = "$BinDir\THIRD_PARTY_LICENSES.md"
$NoticesCandidates = @()
if ($PSScriptRoot) {
    $NoticesCandidates += "$PSScriptRoot\..\THIRD_PARTY_LICENSES.md"
    $NoticesCandidates += "$PSScriptRoot\THIRD_PARTY_LICENSES.md"
}
$NoticesCandidates += ".\THIRD_PARTY_LICENSES.md"
$NoticesSource = $null
foreach ($NoticesCand in $NoticesCandidates) {
    if (Test-Path $NoticesCand) {
        $NoticesSource = $NoticesCand
        break
    }
}
if ($NoticesSource) {
    Copy-Item -Path $NoticesSource -Destination $NoticesTarget -Force
} else {
    try {
        Invoke-WebRequest -Uri "$ReleaseBaseUrl/THIRD_PARTY_LICENSES.md" -OutFile $NoticesTarget -UseBasicParsing -ErrorAction Stop
    } catch {
        Write-Warning "Could not install THIRD_PARTY_LICENSES.md alongside the binary: $($_.Exception.Message)"
    }
}

# 5. Persist to User PATH
$UserPath = [Environment]::GetEnvironmentVariable("Path", [EnvironmentVariableTarget]::User)
if ($UserPath -notlike "*$BinDir*") {
    Write-Host "Adding $BinDir to User PATH..." -ForegroundColor Cyan
    $NewPath = "$UserPath;$BinDir".Trim(';')
    [Environment]::SetEnvironmentVariable("Path", $NewPath, [EnvironmentVariableTarget]::User)
    $env:PATH = "$env:PATH;$BinDir"
    Write-Host "PATH updated successfully." -ForegroundColor Green
}

# 5. Create Desktop & Start Menu Shortcuts for normal desktop users
try {
    $WshShell = New-Object -ComObject WScript.Shell
    $DesktopPath = [Environment]::GetFolderPath("Desktop")
    $StartMenuPath = [Environment]::GetFolderPath("Programs")

    # Create silent GUI launcher script so non-developers see zero terminal window
    $VbsLauncher = "$BinDir\voxforge-gui.vbs"
    Set-Content -Path $VbsLauncher -Value 'CreateObject("Wscript.Shell").Run "cmd /c voxforge serve --open", 0, False' -Force

    # Desktop Shortcut
    $DesktopShortcut = $WshShell.CreateShortcut("$DesktopPath\VoxForge.lnk")
    $DesktopShortcut.TargetPath = "wscript.exe"
    $DesktopShortcut.Arguments = "`"$VbsLauncher`""
    $DesktopShortcut.WorkingDirectory = "$InstallBase"
    $DesktopShortcut.Description = "VoxForge Studio (browser mode)"
    $DesktopShortcut.IconLocation = $IconSource
    $DesktopShortcut.Save()

    # Start Menu Shortcut
    $StartShortcut = $WshShell.CreateShortcut("$StartMenuPath\VoxForge.lnk")
    $StartShortcut.TargetPath = "wscript.exe"
    $StartShortcut.Arguments = "`"$VbsLauncher`""
    $StartShortcut.WorkingDirectory = "$InstallBase"
    $StartShortcut.Description = "VoxForge Studio (browser mode)"
    $StartShortcut.IconLocation = $IconSource
    $StartShortcut.Save()

    Write-Host "Created Desktop and Start Menu shortcuts." -ForegroundColor Green
} catch {
    # Non-fatal if shortcut creation is restricted
}

# 6. Hardware validation
Write-Host "`nProbing system hardware..." -ForegroundColor Cyan
& $TargetExe hardware

Write-Host @"

==================================================
  VoxForge CLI + Browser Studio Ready!
==================================================

Studio (browser mode): Double-click 'VoxForge' on your Desktop
Start in terminal:     voxforge serve --open
Native Desktop App:    Use VoxForge_Setup_x64.exe or VoxForge-Windows-x64.zip
MCP Server (stdio):    voxforge mcp
Self-Update CLI:       voxforge update --yes
Direct synthesis:      voxforge synth "Hello from VoxForge"
Documentation & API:   http://localhost:8080/docs

"@ -ForegroundColor Green
