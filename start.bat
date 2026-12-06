@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8787

echo 检查端口 %PORT% ...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
  echo 端口被占用，结束进程 %%p
  taskkill /PID %%p /F >nul 2>&1
)
timeout /t 1 >nul

where node >nul 2>&1
if errorlevel 1 (
  echo 没找到 node。请先装 Node.js 18+：https://nodejs.org
  pause
  exit /b 1
)

where zstd >nul 2>&1
if errorlevel 1 (
  if exist "%~dp0zstd.exe" (
    set ZSTD=%~dp0zstd.exe
  ) else (
    echo 提示：没找到 zstd，能排盘但出不了 13 维原文解读。
    echo 把 zstd.exe 放到本目录即可自动使用，或装进 PATH。
  )
)

echo 启动服务：http://localhost:%PORT%
start "" http://localhost:%PORT%
node server.mjs
pause
