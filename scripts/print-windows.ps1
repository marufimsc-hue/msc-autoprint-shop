param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("list", "print")]
    [string]$Action,

    [string]$FilePath = "",
    [string]$PrinterName = "",
    [int]$Copies = 1,
    [ValidateSet("bw", "color")]
    [string]$ColorMode = "bw",
    [switch]$ExactA4,
    [switch]$FirstPageOnly,
    [string]$PaperType = "plain",
    [string]$PrintQuality = "standard",
    [double]$MarginMm = -1,
    [string]$ResultFile = ""
)

$ErrorActionPreference = "Stop"

function Write-JsonResult($obj) {
    $json = $obj | ConvertTo-Json -Depth 6 -Compress
    if ($ResultFile) {
        try {
            [IO.File]::WriteAllText($ResultFile, $json, (New-Object System.Text.UTF8Encoding $false))
        } catch {}
    }
    try {
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    } catch {
        Write-Output $json
    }
}

function Get-InstalledPrinterList {
    Add-Type -AssemblyName System.Drawing
    $defaultName = ""
    try {
        $defaultSettings = New-Object System.Drawing.Printing.PrinterSettings
        $defaultName = $defaultSettings.PrinterName
    } catch {}

    # Enumerate installed printers instantly without blocking on offline network drivers.
    # Admin Panel lets the shop owner toggle Color/B&W per printer explicitly.
    $list = @()
    foreach ($name in [System.Drawing.Printing.PrinterSettings]::InstalledPrinters) {
        $isNonColorVirtual = $name -match '^(Fax|OneNote|Microsoft XPS)'
        $list += [PSCustomObject]@{
            name          = [string]$name
            supportsColor = (-not $isNonColorVirtual)
            isDefault     = ($name -eq $defaultName)
        }
    }
    return $list
}

function Test-IsVirtualPrinter([string]$Name) {
    return ($Name -match '^(Fax|OneNote|Microsoft XPS|Microsoft Print to PDF|Master PDF Editor|AnyDesk Printer)')
}

function Resolve-TargetPrinter([string]$RequestedPrinter) {
    Add-Type -AssemblyName System.Drawing
    $installed = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object { [string]$_ })
    if ($installed.Count -eq 0) {
        throw "No Windows printers are installed on this PC."
    }

    $req = ([string]$RequestedPrinter).Trim()
    $isPlaceholder = (-not $req) -or ($req -match '^(Default\s*Printer|Default\s*Shop\s*Printer|Default)$')

    if (-not $isPlaceholder) {
        foreach ($p in $installed) {
            if ($p.Equals($req, [System.StringComparison]::OrdinalIgnoreCase)) {
                return $p
            }
        }
        $avail = $installed -join ", "
        throw "Printer '$req' is not installed on this PC. Available printers: $avail"
    }

    $winDefault = ""
    try {
        $ps = New-Object System.Drawing.Printing.PrinterSettings
        $winDefault = [string]$ps.PrinterName
    } catch {}

    if ($winDefault -and ($installed -contains $winDefault) -and (-not (Test-IsVirtualPrinter $winDefault))) {
        return $winDefault
    }
    foreach ($p in $installed) {
        if (-not (Test-IsVirtualPrinter $p)) {
            return $p
        }
    }
    if ($winDefault -and ($installed -contains $winDefault)) {
        return $winDefault
    }
    return $installed[0]
}

function Find-SumatraPdf {
    $candidates = @(
        "C:\Program Files\SumatraPDF\SumatraPDF.exe",
        "C:\Program Files (x86)\SumatraPDF\SumatraPDF.exe",
        "$env:LOCALAPPDATA\SumatraPDF\SumatraPDF.exe"
    )
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) {
            return $c
        }
    }
    $cmd = Get-Command "SumatraPDF.exe" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Print-ImageSilent {
    param(
        [string]$PathToFile,
        [string]$TargetPrinter,
        [int]$NumCopies,
        [bool]$UseColor,
        [bool]$UseExactA4 = $false,
        [string]$PaperType = "plain",
        [string]$PrintQuality = "standard",
        [double]$MarginMm = -1
    )

    Add-Type -AssemblyName System.Drawing

    $img = [System.Drawing.Image]::FromFile($PathToFile)
    try {
        $doc = New-Object System.Drawing.Printing.PrintDocument
        $doc.PrinterSettings.PrinterName = $TargetPrinter
        if (-not $doc.PrinterSettings.IsValid) {
            throw "Printer '$TargetPrinter' is not valid or not available."
        }
        $doc.PrinterSettings.Copies = [int16]([Math]::Max(1, [Math]::Min(500, $NumCopies)))
        $doc.DefaultPageSettings.Color = $UseColor
        $doc.OriginAtMargins = $false

        # Always select A4 paper size when supported so Letter/A4 mismatch never clips content
        foreach ($ps in $doc.PrinterSettings.PaperSizes) {
            if ($ps.Kind -eq [System.Drawing.Printing.PaperKind]::A4) {
                try { $doc.DefaultPageSettings.PaperSize = $ps } catch {}
                break
            }
        }

        if ($UseExactA4) {
            $doc.DefaultPageSettings.Landscape = $false
        } else {
            $doc.DefaultPageSettings.Landscape = ($img.Width -gt $img.Height)
        }

        # Apply high-quality & photo paper source preference when admin selects Photo Paper
        $isPhotoPaper = $PaperType -in @("photo_glossy", "photo_matte", "photo_heavy")
        if ($isPhotoPaper -or $PrintQuality -eq "high") {
            try {
                $highRes = $null
                $bestDpi = 0
                foreach ($res in $doc.PrinterSettings.PrinterResolutions) {
                    if ($res.Kind -eq [System.Drawing.Printing.PrinterResolutionKind]::High) {
                        $highRes = $res
                        break
                    }
                    if ($res.X -gt $bestDpi) {
                        $bestDpi = $res.X
                        $highRes = $res
                    }
                }
                if ($highRes) {
                    $doc.DefaultPageSettings.PrinterResolution = $highRes
                }
            } catch {}
        }
        if ($isPhotoPaper) {
            try {
                foreach ($src in $doc.PrinterSettings.PaperSources) {
                    if ($src.SourceName -match 'Photo|Glossy|Rear') {
                        $doc.DefaultPageSettings.PaperSource = $src
                        break
                    }
                }
            } catch {}
        }

        # Effective symmetric margin from physical paper edge (in 1/100 inch).
        # Default: 9mm (~0.35 in) for A4 docs, 0mm (clamped to HardMargin) for ExactA4 Passport/ID sheets.
        $effectiveMm = if ($MarginMm -ge 0) { $MarginMm } elseif ($UseExactA4) { 0.0 } else { 9.0 }
        $targetM = [Math]::Max(0.0, ($effectiveMm / 25.4) * 100.0)
        $mInt = [int][Math]::Round($targetM)
        $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins($mInt, $mInt, $mInt, $mInt)
        $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController

        $doc.add_PrintPage({
            param($sender, $e)
            # Graphics origin (0,0) is at (HardMarginX, HardMarginY) when OriginAtMargins = $false.
            # Compute target rect in physical page coordinates, then offset by HardMargin so nothing clips!
            $hardX = [double]$e.PageSettings.HardMarginX
            $hardY = [double]$e.PageSettings.HardMarginY
            $pageW = [double]$e.PageBounds.Width
            $pageH = [double]$e.PageBounds.Height
            $clipW = [double]$e.Graphics.VisibleClipBounds.Width
            $clipH = [double]$e.Graphics.VisibleClipBounds.Height
            if ($clipW -le 0 -or $clipW -gt $pageW) { $clipW = [Math]::Max(100.0, $pageW - 2.0 * $hardX) }
            if ($clipH -le 0 -or $clipH -gt $pageH) { $clipH = [Math]::Max(100.0, $pageH - 2.0 * $hardY) }

            $rightHard = [Math]::Max(0.0, $pageW - $hardX - $clipW)
            $bottomHard = [Math]::Max(0.0, $pageH - $hardY - $clipH)

            $leftPhys = [Math]::Max($hardX, $targetM)
            $topPhys = [Math]::Max($hardY, $targetM)
            $rightPhys = [Math]::Max($rightHard, $targetM)
            $bottomPhys = [Math]::Max($bottomHard, $targetM)

            $availW = [Math]::Max(50.0, $pageW - $leftPhys - $rightPhys)
            $availH = [Math]::Max(50.0, $pageH - $topPhys - $bottomPhys)

            $imgW = [double]$img.Width
            $imgH = [double]$img.Height
            $ratio = [Math]::Min($availW / $imgW, $availH / $imgH)
            $drawW = $imgW * $ratio
            $drawH = $imgH * $ratio

            $posX = ($leftPhys - $hardX) + ($availW - $drawW) / 2.0
            $posY = ($topPhys - $hardY) + ($availH - $drawH) / 2.0

            if ($posX -lt 0) { $posX = 0 }
            if ($posY -lt 0) { $posY = 0 }
            if ($posX + $drawW -gt $clipW) { $drawW = $clipW - $posX }
            if ($posY + $drawH -gt $clipH) { $drawH = $clipH - $posY }

            $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $e.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $e.Graphics.DrawImage($img, [float]$posX, [float]$posY, [float]$drawW, [float]$drawH)
            $e.HasMorePages = $false
        })

        $doc.Print()
    }
    finally {
        $img.Dispose()
    }
}

function Print-PdfSilent {
    param(
        [string]$PathToFile,
        [string]$TargetPrinter,
        [int]$NumCopies,
        [bool]$UseColor,
        [bool]$UseFirstPageOnly = $false
    )

    $sumatra = Find-SumatraPdf
    if ($sumatra) {
        $colorFlag = if ($UseColor) { "color" } else { "monochrome" }
        $settings = if ($UseFirstPageOnly) {
            "1-1,${NumCopies}x,${colorFlag},paper=A4,fit"
        } else {
            "${NumCopies}x,${colorFlag},paper=A4,fit"
        }
        $proc = Start-Process -FilePath $sumatra `
            -ArgumentList @("-print-to", "`"$TargetPrinter`"", "-print-settings", $settings, "-silent", "`"$PathToFile`"") `
            -Wait -PassThru -WindowStyle Hidden
        if ($proc.ExitCode -ne 0) {
            throw "SumatraPDF exited with code $($proc.ExitCode)."
        }
        return "sumatra"
    }

    # Fallback: use Windows shell printto verb (uses default PDF viewer, e.g. Master PDF Editor / Adobe Reader)
    for ($i = 0; $i -lt [Math]::Max(1, $NumCopies); $i++) {
        $proc = Start-Process -FilePath $PathToFile -Verb PrintTo -ArgumentList "`"$TargetPrinter`"" -PassThru -WindowStyle Hidden
        Start-Sleep -Seconds 2
    }
    return "shell_printto_note_install_sumatrapdf_for_color_control"
}

try {
    if ($Action -eq "list") {
        $printers = Get-InstalledPrinterList
        Write-JsonResult ([PSCustomObject]@{
            ok       = $true
            printers = $printers
        })
        exit 0
    }

    if ($Action -eq "print") {
        if (-not $FilePath -or -not (Test-Path -LiteralPath $FilePath)) {
            throw "File not found: $FilePath"
        }
        $PrinterName = Resolve-TargetPrinter -RequestedPrinter $PrinterName

        $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
        $useColor = ($ColorMode -eq "color")
        $safeCopies = [Math]::Max(1, [Math]::Min(500, $Copies))

        if ($ext -in @(".png", ".jpg", ".jpeg", ".webp", ".bmp")) {
            if ($ext -eq ".webp") {
                throw "WebP direct printing is not supported by .NET Framework GDI+. Please upload JPG/PNG (the browser cropper automatically exports JPG/PNG)."
            }
            Print-ImageSilent -PathToFile $FilePath -TargetPrinter $PrinterName -NumCopies $safeCopies -UseColor $useColor -UseExactA4 $ExactA4.IsPresent -PaperType $PaperType -PrintQuality $PrintQuality -MarginMm $MarginMm
            Write-JsonResult ([PSCustomObject]@{
                ok        = $true
                method    = "gdi_image"
                printer   = $PrinterName
                copies    = $safeCopies
                color     = $useColor
                paperType = $PaperType
            })
            exit 0
        }
        elseif ($ext -eq ".pdf") {
            $method = Print-PdfSilent -PathToFile $FilePath -TargetPrinter $PrinterName -NumCopies $safeCopies -UseColor $useColor -UseFirstPageOnly $FirstPageOnly.IsPresent
            Write-JsonResult ([PSCustomObject]@{
                ok      = $true
                method  = $method
                printer = $PrinterName
                copies  = $safeCopies
                color   = $useColor
            })
            exit 0
        }
        else {
            throw "Unsupported file extension for direct printing: $ext"
        }
    }
}
catch {
    Write-JsonResult ([PSCustomObject]@{
        ok    = $false
        error = $_.Exception.Message
    })
    exit 1
}
