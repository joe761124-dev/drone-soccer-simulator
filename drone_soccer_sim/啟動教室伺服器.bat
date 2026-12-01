@echo off
chcp 65001 >nul
cd /d "%~dp0"
title FAI F9A Drone Soccer - LAN Server
node server.js --open
pause
