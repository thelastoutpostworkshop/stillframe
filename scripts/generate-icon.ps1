$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$assetFolder = Join-Path $PSScriptRoot '..\assets'
$frames = @()
foreach ($size in @(16, 32, 48, 64, 128, 256)) {
    $bitmap = New-Object System.Drawing.Bitmap($size, $size)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.ScaleTransform($size / 256.0, $size / 256.0)
    $background = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#122d35'))
    $backCard = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#356a68'))
    $frontCard = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#d8f2e8'))
    $sun = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#348c79'))
    $mountain = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#236659'))
    $graphics.FillRectangle($background, 0, 0, 256, 256)
    $graphics.FillRectangle($backCard, 62, 53, 144, 150)
    $graphics.FillRectangle($frontCard, 42, 39, 150, 157)
    $graphics.FillEllipse($sun, 126, 69, 34, 34)
    $points = @([System.Drawing.Point]::new(55,166), [System.Drawing.Point]::new(94,109), [System.Drawing.Point]::new(125,145), [System.Drawing.Point]::new(145,122), [System.Drawing.Point]::new(179,166))
    $graphics.FillPolygon($mountain, [System.Drawing.Point[]]$points)
    $buffer = New-Object System.IO.MemoryStream
    $bitmap.Save($buffer, [System.Drawing.Imaging.ImageFormat]::Png)
    $frames += ,@{ Size = $size; Bytes = $buffer.ToArray() }
    $graphics.Dispose()
    $bitmap.Dispose()
    $buffer.Dispose()
    foreach ($brush in @($background, $backCard, $frontCard, $sun, $mountain)) { $brush.Dispose() }
}
$output = [System.IO.File]::Create((Join-Path $assetFolder 'icon.ico'))
$writer = New-Object System.IO.BinaryWriter($output)
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$frames.Count)
    $offset = 6 + 16 * $frames.Count
    foreach ($frame in $frames) {
        $dimension = if ($frame.Size -eq 256) { 0 } else { $frame.Size }
        $writer.Write([byte]$dimension)
        $writer.Write([byte]$dimension)
        $writer.Write([byte]0)
        $writer.Write([byte]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$frame.Bytes.Length)
        $writer.Write([uint32]$offset)
        $offset += $frame.Bytes.Length
    }
    foreach ($frame in $frames) { $writer.Write([byte[]]$frame.Bytes) }
} finally {
    $writer.Dispose()
    $output.Dispose()
}
Write-Output 'Generated assets/icon.ico (16-256 px).'
