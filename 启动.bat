@echo off
chcp 936 >nul 2>&1
cd /d "%~dp0"
setlocal
title BBQDy - 本地短视频库
set "PORT=8765"

rem ---- 找 Python（.venv 优先，其次本机安装版，最后 PATH，跳过 Microsoft Store 占位） ----
set "PY="
if exist ".venv\Scripts\python.exe" set "PY=.venv\Scripts\python.exe"
if not defined PY if exist "%LocalAppData%\Programs\Python\Python39\python.exe" set "PY=%LocalAppData%\Programs\Python\Python39\python.exe"
if not defined PY (
    for /f "delims=" %%I in ('%SystemRoot%\System32\where.exe python 2^>nul') do (
        if not defined PY echo %%I | %SystemRoot%\System32\findstr.exe /i /c:"WindowsApps" >nul || set "PY=%%I"
    )
)
if not defined PY (
    for /f "delims=" %%I in ('%SystemRoot%\System32\where.exe py 2^>nul') do if not defined PY set "PY=py"
)
if not defined PY (
    echo.
    echo   [错误] 没有找到 Python。请安装 Python 3.9 以上版本，
    echo   安装时勾选 "Add python.exe to PATH"，然后重试。
    echo.
    pause
    exit /b 1
)

rem ---- 探测服务是否已在跑（python 直连端口，不依赖 netstat） ----
"%PY%" -c "import socket,sys;s=socket.socket();s.settimeout(0.6);sys.exit(0 if s.connect_ex(('127.0.0.1',%PORT%))==0 else 1)" >nul 2>&1
if not errorlevel 1 (
    echo.
    echo   BBQDy 已经在运行，直接打开页面…
    start "" "http://127.0.0.1:%PORT%/"
    ping -n 3 127.0.0.1 >nul
    exit /b 0
)

echo ============================================
echo    BBQDy · 本地短视频库
echo    本机   http://127.0.0.1:%PORT%
echo    关闭本窗口即停止服务
echo ============================================
echo.

rem ---- 4 秒后自动打开浏览器（给服务留启动时间） ----
start "" /min cmd /c "ping -n 5 127.0.0.1 >nul & start "" http://127.0.0.1:%PORT%/"

rem ---- 前台运行服务，关掉窗口即停止 ----
"%PY%" app.py --port %PORT%
set "RC=%errorlevel%"
echo.
if not "%RC%"=="0" (
    echo   [服务异常退出] 退出码 %RC%，请把上面的报错信息截图反馈。
) else (
    echo   服务已停止。
)
pause
exit /b %RC%