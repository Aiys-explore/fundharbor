@echo off
setlocal
cd /d "%~dp0.."
set "MODE="
set "CHECK="
if /I "%~1"=="demo" set "MODE=--demo"
if /I "%~2"=="--check" set "CHECK=--check"
set "HOST=runtime\python.exe"
set "KIND=portable"
"%HOST%" -I -S -B "app\launch.py" --probe >nul 2>&1
if not errorlevel 1 goto ready
for %%H in ("%LocalAppData%\Programs\Python\Python314\python.exe" "%ProgramFiles%\Python314\python.exe") do (
    if exist "%%~fH" (
        "%%~fH" -I -S -B "app\launch.py" --probe >nul 2>&1
        if not errorlevel 1 (
            set "HOST=%%~fH"
            set "KIND=installed CPython 3.14"
            goto ready
        )
    )
)
echo Word temporary storage unavailable. Local PDF layout is still available.
:ready
echo FundHarbor ^| %KIND%
"%HOST%" -I -S -B "app\launch.py" %MODE% %CHECK%
exit /b %errorlevel%
