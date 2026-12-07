param(
    [string]$SourceDir = (Join-Path $PSScriptRoot 'src'),
    [string]$OutputPath = (Join-Path $PSScriptRoot 'dist\红果下载器.exe'),
    [string]$IconPath = (Join-Path $PSScriptRoot 'app.ico'),
    [string]$NodeVersion = '24.22.3'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$SourceDir = [IO.Path]::GetFullPath($SourceDir)
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
$runtime = & (Join-Path $PSScriptRoot 'scripts\prepare-node.ps1') -Version $NodeVersion
$buildDir = Join-Path $PSScriptRoot '.build'
New-Item -ItemType Directory -Path $buildDir -Force | Out-Null
$payloadPath = Join-Path $buildDir 'payload.zip'
$files = [Collections.Generic.List[object]]::new()
$files.Add([pscustomobject]@{ Path = $runtime.NodePath; Name = 'node.exe' })
$files.Add([pscustomobject]@{ Path = $runtime.LicensePath; Name = 'licenses/NODE-LICENSE.txt' })
foreach ($notice in @('LICENSE', 'THIRD_PARTY_NOTICES.md')) {
    $noticePath = Join-Path $PSScriptRoot $notice
    if (-not (Test-Path -LiteralPath $noticePath -PathType Leaf)) { throw "Required license file is missing: $noticePath" }
    $files.Add([pscustomobject]@{ Path = $noticePath; Name = "licenses/$notice" })
}
foreach ($f in Get-ChildItem -LiteralPath $SourceDir -File -Filter '*.mjs') {
    if ($f.Name -notmatch '\.(test|spec)\.mjs$') {
        $files.Add([pscustomobject]@{ Path = $f.FullName; Name = $f.Name })
    }
}
# The public distribution never includes the private/local series-index snapshot.
# Users may build their own index after launching the application.
foreach ($folder in @('gui', 'hglib')) {
    $folderPath = Join-Path $SourceDir $folder
    if (-not (Test-Path -LiteralPath $folderPath -PathType Container)) { throw "Required source directory is missing: $folderPath" }
    foreach ($f in Get-ChildItem -LiteralPath $folderPath -File -Recurse) {
        $files.Add([pscustomobject]@{ Path = $f.FullName; Name = $f.FullName.Substring($SourceDir.Length + 1).Replace('\', '/') })
    }
}
if (-not (Test-Path -LiteralPath $IconPath -PathType Leaf)) { throw "Missing app icon: $IconPath" }
$output = [IO.File]::Open($payloadPath, [IO.FileMode]::Create)
$archive = [IO.Compression.ZipArchive]::new($output, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($f in ($files | Sort-Object Name)) {
        $entry = $archive.CreateEntry($f.Name, [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = [DateTimeOffset]::new(2020, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        $inputStream = [IO.File]::OpenRead($f.Path)
        $entryStream = $entry.Open()
        try { $inputStream.CopyTo($entryStream) } finally { $inputStream.Dispose(); $entryStream.Dispose() }
    }
} finally { $archive.Dispose(); $output.Dispose() }
$hash = (Get-FileHash -LiteralPath $payloadPath -Algorithm SHA256).Hash.ToLowerInvariant()
$buildInfo = Join-Path $buildDir 'BuildInfo.cs'
[IO.File]::WriteAllText($buildInfo, ('internal static class BuildInfo { public const string Version = "2.0.2"; public const string PayloadHash = "' + $hash + '"; }'), [Text.UTF8Encoding]::new($false))
New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($OutputPath)) -Force | Out-Null
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) { throw 'The Windows .NET Framework 4.x C# compiler is required.' }
$compilerArgs = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/utf8output', '/codepage:65001',
    "/out:$OutputPath", "/win32icon:$IconPath", "/resource:$IconPath,app.ico", "/resource:$payloadPath,payload.zip",
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Management.dll',
    '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll',
    (Join-Path $PSScriptRoot 'Launcher.cs'), $buildInfo)
& $csc @compilerArgs
if ($LASTEXITCODE -ne 0) { throw "C# compilation failed: $LASTEXITCODE" }
$exeHash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
$sumsPath = Join-Path ([IO.Path]::GetDirectoryName($OutputPath)) 'SHA256SUMS.txt'
[IO.File]::WriteAllText($sumsPath, ($exeHash + '  ' + [IO.Path]::GetFileName($OutputPath) + "`n"), [Text.UTF8Encoding]::new($false))
[pscustomobject]@{ Output = $OutputPath; Bytes = (Get-Item -LiteralPath $OutputPath).Length; Version = '2.0.2'; NodeVersion = $runtime.Version; NodeSha256 = $runtime.NodeSha256; PayloadFiles = $files.Count; PayloadHash = $hash; Sha256 = $exeHash }
