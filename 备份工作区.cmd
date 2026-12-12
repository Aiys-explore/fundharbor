@echo off
setlocal
cd /d "%~dp0"
"runtime\python.exe" -B "app\snapshot.py"
pause
