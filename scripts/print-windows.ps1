param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("list", "print")]
    [string]$Action,

    [string]$FilePath = "",
    [string]$PrinterName = "",
    [int]$Copies = 1,
    [ValidateSet("bw", "color")]
    [string]$ColorMode = "bw",

    [ValidateSet("fit", "actual_a4")]
    [string]$FitMode = "fit"
)

$ErrorActionPreference = "Stop"

function Write-JsonResult($obj) {
    $obj | ConvertTo-Json -Depth 6 -Compress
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
        [string]$ImageFitMode = "fit"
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
        $doc.DefaultPageSettings.Landscape = ($img.Width -gt $img.Height)
        if ($ImageFitMode -eq "actual_a4") {
            # Pre-composed 300 DPI A4 sheet (ID Card / Passport 1.2x1.5") already has safe white margins.
            # Print across full PageBounds so physical CR80 & 1.2x1.5" dimensions come out TRUE-TO-SIZE!
            $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
        } else {
            $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(25, 25, 25, 25)
        }
        $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController

        $doc.add_PrintPage({
            param($sender, $e)
            $bounds = if ($ImageFitMode -eq "actual_a4") { $e.PageBounds } else { $e.MarginBounds }
            $imgW = [double]$img.Width
            $imgH = [double]$img.Height
            $ratio = [Math]::Min($bounds.Width / $imgW, $bounds.Height / $imgH)
            $drawW = [int]([Math]::Round($imgW * $ratio))
            $drawH = [int]([Math]::Round($imgH * $ratio))
            $posX = [int]($bounds.Left + ($bounds.Width - $drawW) / 2)
            $posY = [int]($bounds.Top + ($bounds.Height - $drawH) / 2)

            $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $e.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $e.Graphics.DrawImage($img, $posX, $posY, $drawW, $drawH)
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
        [bool]$UseColor
    )

    $sumatra = Find-SumatraPdf
    if ($sumatra) {
        $colorFlag = if ($UseColor) { "color" } else { "monochrome" }
        $settings = "${NumCopies}x,${colorFlag},fit"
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
        if (-not $PrinterName) {
            Add-Type -AssemblyName System.Drawing
            $ps = New-Object System.Drawing.Printing.PrinterSettings
            $PrinterName = $ps.PrinterName
        }

        $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
        $useColor = ($ColorMode -eq "color")
        $safeCopies = [Math]::Max(1, [Math]::Min(500, $Copies))

        if ($ext -in @(".png", ".jpg", ".jpeg", ".webp", ".bmp")) {
            if ($ext -eq ".webp") {
                throw "WebP direct printing is not supported by .NET Framework GDI+. Please upload JPG/PNG (the browser cropper automatically exports JPG/PNG)."
            }
            Print-ImageSilent -PathToFile $FilePath -TargetPrinter $PrinterName -NumCopies $safeCopies -UseColor $useColor -ImageFitMode $FitMode
            Write-JsonResult ([PSCustomObject]@{
                ok      = $true
                method  = "gdi_image"
                fitMode = $FitMode
                printer = $PrinterName
                copies  = $safeCopies
                color   = $useColor
            })
            exit 0
        }
        elseif ($ext -eq ".pdf") {
            $method = Print-PdfSilent -PathToFile $FilePath -TargetPrinter $PrinterName -NumCopies $safeCopies -UseColor $useColor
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
