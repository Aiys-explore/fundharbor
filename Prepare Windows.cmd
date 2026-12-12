@echo off
setlocal
title FundHarbor - Prepare Windows
cd /d "%~dp0"
if exist "runtime\python.exe" goto verify
echo Downloading official Python, Node.js and Python packages for this folder only.
echo No administrator rights are needed. See dependencies.json for URLs and SHA-256 values.
if not exist ".downloads" mkdir ".downloads"
if errorlevel 1 goto error
set "FH_STAGE=.downloads\python-%random%-%random%"
if exist "%FH_STAGE%" goto error
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop';$s=(Get-Content -LiteralPath 'dependencies.json' -Encoding UTF8 -Raw | ConvertFrom-Json).python;$file='.downloads\python-3.14.6-embed-amd64.zip';$uri='https://www.python.org/ftp/python/3.14.6/python-3.14.6-embed-amd64.zip';if ($s.url -ne $uri) {throw 'Unexpected interpreter URL'};if(-not(Test-Path -LiteralPath $file)){Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $file};$sha=[Security.Cryptography.SHA256]::Create();$stream=[IO.File]::OpenRead((Resolve-Path -LiteralPath $file).Path);try{$h=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')}finally{$stream.Dispose();$sha.Dispose()};if ($h -ne 'df901e84a896ff1ee720ad03377e0c8d8c2244fda79808aeeaff6316df1cb75c' -or $h -ne $s.sha256) {throw 'Unexpected Python archive'}; Add-Type -AssemblyName System.IO.Compression.FileSystem;[IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $file).Path, (Join-Path (Get-Location).Path $env:FH_STAGE))"
if errorlevel 1 goto error
"%FH_STAGE%\python.exe" -I -S -B "tools\restore.py"
if errorlevel 1 goto error
goto ready
:verify
"runtime\python.exe" -I -S -B "tools\restore.py" --verify
if errorlevel 1 goto error
:ready
echo Ready. Open FundHarbor Demo.cmd for the fictional workspace.
if /I not "%~1"=="--check" pause
exit /b 0
:error
echo Preparation failed. Review the error above. Keep existing workspaces intact.
if /I not "%~1"=="--check" pause
exit /b 1
