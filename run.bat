@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动账单显微镜...
start "" http://127.0.0.1:8848
python app.py --port 8848
pause
