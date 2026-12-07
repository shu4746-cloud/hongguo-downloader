param(
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version = '24.22.3'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$repoRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $repoRoot '.node-runtime'
$downloadsDir = Join-Path $runtimeDir 'downloads'
New-Item -ItemType Directory -Path $downloadsDir -Force | Out-Null
$archiveName = "node-v$Version-win-x64.zip"
$baseUrl = "https://nodejs.org/dist/v$Version"
$archivePath = Join-Path $downloadsDir $archiveName
$sumsPath = Join-Path $downloadsDir "SHASUMS256-v$Version.txt"
Invoke-WebRequest -Uri "$baseUrl/SHASUMS256.txt" -OutFile $sumsPath -UseBasicParsing -TimeoutSec 60
$sums = Get-Content -LiteralPath $sumsPath
function Find-OfficialHash([string]$fileName) {
    $matches = @($sums | Where-Object { $_ -match ('^([a-fA-F0-9]{64})\s+\*?' + [Regex]::Escape($fileName) + '$') })
    if ($matches.Count -ne 1) { throw "The official checksum list does not contain exactly one entry for $fileName" }
    return ($matches[0] -split '\s+')[0].ToLowerInvariant()
}
$archiveHash = Find-OfficialHash $archiveName
$nodeHash = Find-OfficialHash 'win-x64/node.exe'
if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) {
    $partialPath = $archivePath + '.part'
    Invoke-WebRequest -Uri "$baseUrl/$archiveName" -OutFile $partialPath -UseBasicParsing -TimeoutSec 300
    $downloadHash = (Get-FileHash -LiteralPath $partialPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($downloadHash -ne $archiveHash) { throw "SHA-256 mismatch for downloaded $archiveName. The unverified archive was not extracted." }
    Move-Item -LiteralPath $partialPath -Destination $archivePath
}
$actualArchiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualArchiveHash -ne $archiveHash) { throw "SHA-256 mismatch for cached $archiveName. Remove that cached archive and retry." }
$zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
try {
    foreach ($name in @('node.exe', 'LICENSE')) {
        $entry = $zip.GetEntry("node-v$Version-win-x64/$name")
        if ($null -eq $entry) { throw "The verified archive is missing $name" }
        $destination = Join-Path $runtimeDir $name
        $temporary = $destination + '.new'
        $inputStream = $entry.Open()
        $outputStream = [IO.File]::Open($temporary, [IO.FileMode]::Create)
        try { $inputStream.CopyTo($outputStream) } finally { $inputStream.Dispose(); $outputStream.Dispose() }
        if ($name -eq 'node.exe' -and (Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash.ToLowerInvariant() -ne $nodeHash) {
            throw 'The extracted node.exe does not match the official executable checksum.'
        }
        if ((Test-Path -LiteralPath $destination -PathType Leaf) -and
            (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash) {
            Remove-Item -LiteralPath $temporary
        } else {
            Move-Item -LiteralPath $temporary -Destination $destination -Force
        }
    }
} finally { $zip.Dispose() }
$manifest = [ordered]@{ Version = $Version; Source = "$baseUrl/$archiveName"; ArchiveSha256 = $archiveHash; NodeSha256 = $nodeHash }
[IO.File]::WriteAllText((Join-Path $runtimeDir 'manifest.json'), ($manifest | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
[pscustomobject]@{ Version = $Version; NodePath = (Join-Path $runtimeDir 'node.exe'); LicensePath = (Join-Path $runtimeDir 'LICENSE'); ArchiveSha256 = $archiveHash; NodeSha256 = $nodeHash }
