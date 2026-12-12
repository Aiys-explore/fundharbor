@echo off
title FundHarbor - Local Workspace
setlocal
cd /d "%~dp0"
if /I "%~1"=="--check" (
  call "app\launch.cmd" blank --check
  exit /b
)
call "app\launch.cmd" blank
if errorlevel 1 pause

