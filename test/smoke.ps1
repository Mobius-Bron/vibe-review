param([string]$TempRoot=(Join-Path $PSScriptRoot '..\.vscode-test'))
$ErrorActionPreference='Stop'
$extension=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$codePath=Join-Path (Split-Path -Parent (Split-Path -Parent (Get-Command code.cmd).Source)) 'Code.exe'
$base=New-Item -ItemType Directory -Path (Join-Path $TempRoot ([guid]::NewGuid().ToString('N'))) -Force
$folder=(New-Item -ItemType Directory -Path (Join-Path $base.FullName 'ReviewProbe')).FullName
$utf8=[Text.UTF8Encoding]::new($false)
function Write-ProbeFile([string]$Name,[string]$Value) {
    [IO.File]::WriteAllText((Join-Path $folder $Name),$Value,$utf8)
}
function Invoke-ProbeGit {
    & git -C $folder -c core.fsmonitor=false @args
    if ($LASTEXITCODE) {throw "Git setup failed ($LASTEXITCODE)"}
}
Write-ProbeFile '.probe-marker' 'temporary-vibe-review-tests'
Write-ProbeFile 'example.txt' "a`nb`nc`nd`ne`n"
Write-ProbeFile 'other.txt' "old text`n"
Write-ProbeFile 'gone.txt' "deleted line`n"
Invoke-ProbeGit init -q
Invoke-ProbeGit config core.fsmonitor false
Invoke-ProbeGit config core.autocrlf false
Invoke-ProbeGit add .
Invoke-ProbeGit -c user.name=ReviewTest -c user.email=review@example.invalid -c commit.gpgSign=false -c core.hooksPath=.empty-hooks commit -qm initial
$argsList=@("--user-data-dir=`"$base\state`"","--extensions-dir=`"$base\extensions`"","--extensionDevelopmentPath=`"$extension`"","--extensionTestsPath=`"$PSScriptRoot\host.cjs`"","--disable-workspace-trust","--disable-updates","--disable-telemetry","--skip-welcome","--skip-release-notes","--new-window","`"$folder`"")
Write-Output "Test data: $base"
$process=Start-Process -FilePath $codePath -WindowStyle Hidden -PassThru -ArgumentList $argsList -RedirectStandardOutput "$base\out.log" -RedirectStandardError "$base\err.log"
if (-not $process.WaitForExit(100000)) {throw 'VS Code host timed out'}
if(Test-Path -LiteralPath "$base\test.log"){Get-Content -LiteralPath "$base\test.log"}
if ($process.ExitCode -or -not (Select-String -LiteralPath "$base\test.log" -SimpleMatch 'ALL HOST TESTS PASSED' -Quiet)) {
 Get-Content -LiteralPath "$base\err.log" -Tail 20
 throw "Host tests failed ($($process.ExitCode))"
}
