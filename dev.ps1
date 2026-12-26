param([ValidateSet('build','test','package','check','format','install')][string]$Task = 'build')
$ErrorActionPreference='Stop'
$previousPath = $env:Path
Push-Location -LiteralPath $PSScriptRoot
try {
    $npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
    if (-not $npm) {
        $npm = Get-ChildItem -Path "$env:ProgramFiles\Microsoft Visual Studio\*\*\MSBuild\Microsoft\VisualStudio\NodeJs\npm.cmd" -File -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    if (-not $npm) { throw 'Node.js with npm is required (Node 24 LTS recommended).' }
    $env:Path = (Split-Path -Parent $npm) + ';' + $env:Path
    if ($Task -eq 'install' -or -not (Test-Path -LiteralPath 'node_modules\.bin\tsc.cmd')) {
        & $npm ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" }
    }
    if ($Task -ne 'install') {
        & $npm run $Task
        if ($LASTEXITCODE) { throw "$Task failed ($LASTEXITCODE)" }
    }
} finally {
    $env:Path = $previousPath
    Pop-Location
}
