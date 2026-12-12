@echo off
setlocal
cd /d "%~dp0"
if /I "%~1"=="--check" (
  call "FundHarbor Demo.cmd" --check
  exit /b
)
call "FundHarbor Demo.cmd"

