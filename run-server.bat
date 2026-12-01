@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js，请先安装 Node.js 22.5+（国内镜像）：https://npmmirror.com/mirrors/node/
  pause
  exit /b 1
)
node server/app.js
pause
