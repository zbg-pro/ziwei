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
  echo 没找到 node。请先装 Node.js 22.5 以上：https://nodejs.org  ^(或 winget install OpenJS.NodeJS^)
  pause
  exit /b 1
)

rem 预测台用 node:sqlite，要 Node >= 22.5；旧版只关预测台，排盘仍可用
set NODE_MAJOR=0
set NODE_MINOR=0
for /f "tokens=1,2 delims=." %%a in ('node -p "process.versions.node"') do (
  set NODE_MAJOR=%%a
  set NODE_MINOR=%%b
)
if %NODE_MAJOR% LSS 22 (
  echo ⚠ 当前 Node 版本过低（需要 22.5 以上），预测台会关闭；排盘/八字/六爻/测字仍可用。
  echo   升级：winget install OpenJS.NodeJS  或去 https://nodejs.org 装 LTS
)
if %NODE_MAJOR% EQU 22 if %NODE_MINOR% LSS 5 (
  echo ⚠ 当前 Node 版本过低（需要 22.5 以上），预测台会关闭；排盘/八字/六爻/测字仍可用。
  echo   升级：winget install OpenJS.NodeJS  或去 https://nodejs.org 装 LTS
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
