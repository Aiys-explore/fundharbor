@echo off
title FundHarbor - Demo
setlocal
cd /d "%~dp0"
if /I "%~1"=="--check" (
  call "app\launch.cmd" demo --check
  exit /b
)
call "app\launch.cmd" demo
if errorlevel 1 pause

