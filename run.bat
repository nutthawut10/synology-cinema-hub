@echo off
title Synology 18+ Cinema Hub
cd /d "%~dp0"
echo ===================================================
echo     🎬 Synology NAS 18+ Cinema Hub Web Application
echo     NAS IP: http://192.168.0.19:5000/
echo     Web Hub URL: http://192.168.0.35:8088/
echo ===================================================
python app.py
pause
