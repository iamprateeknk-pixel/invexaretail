param(
    [Parameter(Mandatory)][string] $ReleaseDirectory,
    [Parameter(Mandatory)][string] $PortableArchive,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string] $BuildName,
    [Parameter(Mandatory)][ValidatePattern('^\d+$')][string] $BuildNumber,
    [string] $Installer
)

$ErrorActionPreference = 'Stop'
$release = (Resolve-Path -LiteralPath $ReleaseDirectory).Path
$portable = (Resolve-Path -LiteralPath $PortableArchive).Path
$expectedTextVersion = "$BuildName+$BuildNumber"
$expectedFileVersion = "$BuildName.$BuildNumber"

function Assert-ReleaseVersion([string] $file) {
    $info = (Get-Item -LiteralPath $file).VersionInfo
    $fixedVersion = "$($info.FileMajorPart).$($info.FileMinorPart).$($info.FileBuildPart).$($info.FilePrivatePart)"
    # Inno Setup right-pads its version-resource strings with spaces.
    if (([string]$info.ProductName).TrimEnd(' ') -cne 'Invexa Retail' -or
        ([string]$info.ProductVersion).TrimEnd(' ') -cne $expectedTextVersion -or
        $fixedVersion -cne $expectedFileVersion -or $info.IsDebug) {
        throw "Unexpected release identity on $file. Expected Invexa Retail $expectedTextVersion, got $($info.ProductName) $($info.ProductVersion) ($fixedVersion)."
    }
}

Assert-ReleaseVersion (Join-Path $release 'InvexaRetail.exe')

if ($Installer) {
    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
        throw 'The install and uninstall check runs on a disposable GitHub-hosted runner.'
    }
    $setup = (Resolve-Path -LiteralPath $Installer).Path
    Assert-ReleaseVersion $setup
    $appId = '{6F1C2B9E-4D3A-4E8B-9A57-2C1D0E8F7A31}_is1'
    $registrationPaths = @(
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId",
        "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId",
        "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\$appId"
    )
    foreach ($path in $registrationPaths) {
        if (Test-Path -LiteralPath $path) { throw 'A previous Invexa installation exists on the runner.' }
    }
}

foreach ($required in @('InvexaRetail.exe', 'flutter_windows.dll', 'data/app.so', 'data/icudtl.dat')) {
    if (!(Test-Path -LiteralPath (Join-Path $release $required) -PathType Leaf)) {
        throw "Flutter release payload is missing $required."
    }
}
$expected = Get-ChildItem -LiteralPath $release -File -Recurse | ForEach-Object {
    [pscustomobject]@{
        RelativePath = [IO.Path]::GetRelativePath($release, $_.FullName)
        Hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
    }
}

function Assert-Payload([string] $directory, [string] $label) {
    foreach ($file in $expected) {
        $path = Join-Path $directory $file.RelativePath
        if (!(Test-Path -LiteralPath $path -PathType Leaf) -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $file.Hash) {
            throw "$label payload is missing or has changed: $($file.RelativePath)"
        }
    }
    Write-Output "$label matches all $($expected.Count) Flutter release files."
}

$temp = [IO.Directory]::CreateTempSubdirectory('invexa-release-package-').FullName
try {
    $expanded = Join-Path $temp 'portable'
    Expand-Archive -LiteralPath $portable -DestinationPath $expanded
    Assert-Payload $expanded 'Portable ZIP'
    if (@(Get-ChildItem -LiteralPath $expanded -File -Recurse).Count -ne $expected.Count) {
        throw 'Portable ZIP contains unexpected files.'
    }

    if ($Installer) {
        $app = Join-Path $temp 'installed'
        $installLog = Join-Path $temp 'install.log'
        $setupArgs = "/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCLOSEAPPLICATIONS /NOICONS /DIR=`"$app`" /LOG=`"$installLog`""
        $process = Start-Process -FilePath $setup -ArgumentList $setupArgs -WindowStyle Hidden -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "Installer exited with $($process.ExitCode)." }
        $uninstaller = @(Get-ChildItem -LiteralPath $app -File -Filter 'unins???.exe')
        if ($uninstaller.Count -ne 1) { throw 'Expected one uninstaller in the temporary installation.' }
        try {
            Assert-Payload $app 'Installed app'
        } finally {
            $uninstallArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
            $process = Start-Process -FilePath $uninstaller[0].FullName -ArgumentList $uninstallArgs -WindowStyle Hidden -Wait -PassThru
            if ($process.ExitCode -ne 0) { throw "Uninstaller exited with $($process.ExitCode)." }
        }
        foreach ($file in $expected) {
            if (Test-Path -LiteralPath (Join-Path $app $file.RelativePath)) {
                throw "Uninstall left a release file behind: $($file.RelativePath)"
            }
        }
        foreach ($path in $registrationPaths) {
            if (Test-Path -LiteralPath $path) { throw 'The application is still registered after uninstall.' }
        }
        Write-Output 'Silent install and uninstall passed.'
    }
} finally {
    $resolved = (Resolve-Path -LiteralPath $temp).Path
    $temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if ((Split-Path -Parent $resolved) -eq $temporaryRoot -and
        (Split-Path -Leaf $resolved).StartsWith('invexa-release-package-')) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
