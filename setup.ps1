# SignBridge — Setup Script (PowerShell)
# ============================================================
# Run this ONCE before loading the extension in Chrome.
# It creates placeholder icon PNGs and verifies the structure.
#
# Usage (from the SignBridge/ directory):
#   PowerShell -ExecutionPolicy Bypass -File setup.ps1
# ============================================================

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$root = $PSScriptRoot

Write-Host ""
Write-Host "  ✋ SignBridge Setup" -ForegroundColor Magenta
Write-Host "  ─────────────────────────────" -ForegroundColor DarkGray
Write-Host ""

# ── 1. Create required directories
$dirs = @(
    "icons",
    "models",
    "libs\mediapipe",
    "libs\tflite",
    "assets",
    "workers"
)
foreach ($d in $dirs) {
    $path = Join-Path $root $d
    if (-not (Test-Path $path)) {
        New-Item -ItemType Directory -Path $path -Force | Out-Null
        Write-Host "  [+] Created $d" -ForegroundColor Cyan
    } else {
        Write-Host "  [✓] $d" -ForegroundColor Green
    }
}

Write-Host ""

# ── 2. Generate placeholder icon PNGs using .NET (no extra tools needed)
# The extension requires 16x16, 48x48 and 128x128 PNG icons.
# We generate minimal solid-color PNGs here; replace with real icons later.

Add-Type -AssemblyName System.Drawing

function New-PlaceholderIcon {
    param([string]$path, [int]$size)

    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    $g   = [System.Drawing.Graphics]::FromImage($bmp)

    # Background: deep purple
    $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 10, 6, 24))
    $g.FillRectangle($bgBrush, 0, 0, $size, $size)

    # Circle: violet
    $circBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 139, 92, 246))
    $pad  = [int]($size * 0.08)
    $diam = $size - $pad * 2
    $g.FillEllipse($circBrush, $pad, $pad, $diam, $diam)

    # Text: white hand emoji approximation -> just white dot at centre
    if ($size -ge 48) {
        $font  = New-Object System.Drawing.Font("Segoe UI", [int]($size * 0.38), [System.Drawing.FontStyle]::Bold)
        $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
        $sf    = New-Object System.Drawing.StringFormat
        $sf.Alignment = [System.Drawing.StringAlignment]::Center
        $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
        $g.DrawString("SB", $font, $brush, ($size / 2), ($size / 2), $sf)
        $font.Dispose(); $brush.Dispose(); $sf.Dispose()
    }

    $g.Dispose(); $bgBrush.Dispose(); $circBrush.Dispose()
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

$iconSizes = @(16, 48, 128)
foreach ($sz in $iconSizes) {
    $iconPath = Join-Path $root "icons\icon${sz}.png"
    if (-not (Test-Path $iconPath)) {
        New-PlaceholderIcon -path $iconPath -size $sz
        Write-Host "  [+] Generated icons\icon${sz}.png" -ForegroundColor Cyan
    } else {
        Write-Host "  [✓] icons\icon${sz}.png exists" -ForegroundColor Green
    }
}

Write-Host ""

# ── 3. Verify all required source files exist
Write-Host "  Verifying source files..." -ForegroundColor DarkGray
$required = @(
    "manifest.json",
    "background\background.js",
    "content\tts.js",
    "content\transcript.js",
    "content\classifier.js",
    "content\overlay.js",
    "content\bridge.js",
    "content\content.js",
    "styles\overlay.css",
    "popup\popup.html",
    "popup\popup.css",
    "popup\popup.js",
    "assets\labels.json"
)
$missing = @()
foreach ($f in $required) {
    $fp = Join-Path $root $f
    if (Test-Path $fp) {
        Write-Host "  [✓] $f" -ForegroundColor Green
    } else {
        Write-Host "  [✗] MISSING: $f" -ForegroundColor Red
        $missing += $f
    }
}

Write-Host ""

if ($missing.Count -gt 0) {
    Write-Host "  ⚠  $($missing.Count) file(s) missing — check the list above." -ForegroundColor Yellow
} else {
    Write-Host "  ─────────────────────────────" -ForegroundColor DarkGray
    Write-Host "  ✅  Setup complete! Load SignBridge in Chrome:" -ForegroundColor Green
    Write-Host ""
    Write-Host "    1. Open chrome://extensions" -ForegroundColor White
    Write-Host "    2. Enable Developer Mode (top-right toggle)" -ForegroundColor White
    Write-Host "    3. Click 'Load unpacked'" -ForegroundColor White
    Write-Host "    4. Select this folder: $root" -ForegroundColor Cyan
    Write-Host "    5. Open Google Meet or Zoom — SignBridge activates automatically ✋" -ForegroundColor White
    Write-Host ""
}
