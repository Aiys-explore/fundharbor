@echo off
setlocal DisableDelayedExpansion
"%~dp0runtime\python.exe" -B "%~dp0app\portable_backup.py" restore
set "FH_RESULT=%errorlevel%"
pause
exit /b %FH_RESULT%
