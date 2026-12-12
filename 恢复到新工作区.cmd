@echo off
setlocal
cd /d "%~dp0"
if "%~1"=="" (
 echo Drop your workspace backup file onto this launcher in a fresh copy.
 pause
 exit /b 1
)
"runtime\python.exe" -B "app\snapshot.py" --restore "%~f1"
pause
