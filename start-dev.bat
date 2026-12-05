@echo off
setlocal enabledelayedexpansion
title pc28-dev watchdog (:3000)
cd /d "%~dp0"
if not exist tmp mkdir tmp
set LOG=tmp\dev-server.log
set ERRLOG=tmp\dev-server.err.log
set /a fail=0
echo [%date% %time%] watchdog started, checking :3000 every 5s >> "%LOG%"
:loop
netstat -ano | findstr /r ":3000 .*LISTENING" >nul 2>nul
if errorlevel 1 (
  set /a fail+=1
  echo [%date% %time%] service down, starting (attempt !fail!) >> "%LOG%"
  start /b node server.js >> "%LOG%" 2>> "%ERRLOG%"
  if !fail! gtr 3 (
    echo [%date% %time%] repeated failures, waiting 60s before retry >> "%LOG%"
    set /a fail=0
    ping -n 61 127.0.0.1 >nul
  ) else (
    ping -n 11 127.0.0.1 >nul
  )
) else (
  set /a fail=0
  ping -n 6 127.0.0.1 >nul
)
goto loop
