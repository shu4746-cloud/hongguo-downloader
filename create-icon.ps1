$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$base = $PSScriptRoot
$gui = Join-Path $base 'src\gui'
$svg = @'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
<defs><linearGradient id="g" x1="0" y1="0" x2=".85" y2="1"><stop stop-color="#ff8243"/><stop offset="1" stop-color="#e8324d"/></linearGradient></defs>
<rect x="12" y="12" width="232" height="232" rx="58" fill="url(#g)"/>
<rect x="16" y="16" width="224" height="224" rx="54" fill="none" stroke="#fff" stroke-opacity=".18" stroke-width="2"/>
<g fill="none" stroke="#fff" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"><path d="M128 62v91m-41-40 41 41 41-41"/><path d="M77 176v17h102v-17"/></g>
</svg>
'@
[IO.File]::WriteAllText((Join-Path $gui 'icon.svg'), $svg, [Text.UTF8Encoding]::new($false))
function RoundPath([single]$x,[single]$y,[single]$w,[single]$h,[single]$r) {
    $p=[Drawing.Drawing2D.GraphicsPath]::new()
    $d=$r*2
    $p.AddArc($x,$y,$d,$d,180,90); $p.AddArc($x+$w-$d,$y,$d,$d,270,90)
    $p.AddArc($x+$w-$d,$y+$h-$d,$d,$d,0,90); $p.AddArc($x,$y+$h-$d,$d,$d,90,90)
    $p.CloseFigure(); return $p
}
$master=[Drawing.Bitmap]::new(1024,1024,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g=[Drawing.Graphics]::FromImage($master)
$g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.ScaleTransform(4,4)
$shape=RoundPath 12 12 232 232 58
$brush=[Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Point]::new(30,12),[Drawing.Point]::new(214,244),[Drawing.ColorTranslator]::FromHtml('#ff8243'),[Drawing.ColorTranslator]::FromHtml('#e8324d'))
$g.FillPath($brush,$shape)
$border=RoundPath 16 16 224 224 54
$outline=[Drawing.Pen]::new([Drawing.Color]::FromArgb(46,255,255,255),2)
$g.DrawPath($outline,$border)
$pen=[Drawing.Pen]::new([Drawing.Color]::White,18)
$pen.StartCap=$pen.EndCap=[Drawing.Drawing2D.LineCap]::Round
$pen.LineJoin=[Drawing.Drawing2D.LineJoin]::Round
$g.DrawLine($pen,128,62,128,153)
$g.DrawLines($pen,[Drawing.PointF[]]@([Drawing.PointF]::new(87,113),[Drawing.PointF]::new(128,154),[Drawing.PointF]::new(169,113)))
$g.DrawLines($pen,[Drawing.PointF[]]@([Drawing.PointF]::new(77,176),[Drawing.PointF]::new(77,193),[Drawing.PointF]::new(179,193),[Drawing.PointF]::new(179,176)))
$sizes=@(16,20,24,32,40,48,64,128,256)
$images=@()
foreach($size in $sizes) {
    $bmp=[Drawing.Bitmap]::new($size,$size,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $sg=[Drawing.Graphics]::FromImage($bmp)
    $sg.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $sg.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $sg.DrawImage($master,0,0,$size,$size)
    $ms=[IO.MemoryStream]::new(); $bmp.Save($ms,[Drawing.Imaging.ImageFormat]::Png)
    $images+=,@{Size=$size;Data=$ms.ToArray()}
    if($size -eq 256){$bmp.Save((Join-Path $base 'icon-preview.png'),[Drawing.Imaging.ImageFormat]::Png)}
    $ms.Dispose(); $sg.Dispose(); $bmp.Dispose()
}
$stream=[IO.File]::Create((Join-Path $base 'app.ico')); $writer=[IO.BinaryWriter]::new($stream)
$writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
$offset=6+16*$sizes.Count
foreach($im in $images) {
    $dim=if($im.Size -eq 256){0}else{$im.Size}
    $writer.Write([byte]$dim); $writer.Write([byte]$dim); $writer.Write([byte]0); $writer.Write([byte]0)
    $writer.Write([uint16]1); $writer.Write([uint16]32)
    $writer.Write([uint32]$im.Data.Length); $writer.Write([uint32]$offset)
    $offset+=$im.Data.Length
}
foreach($im in $images){$writer.Write([byte[]]$im.Data)}
$writer.Dispose(); $stream.Dispose()
Copy-Item -LiteralPath (Join-Path $base 'app.ico') -Destination (Join-Path $gui 'favicon.ico') -Force
$pen.Dispose(); $outline.Dispose(); $shape.Dispose(); $border.Dispose(); $brush.Dispose(); $g.Dispose(); $master.Dispose()
Write-Output 'Created SVG + 9-size ICO (16–256px).'
