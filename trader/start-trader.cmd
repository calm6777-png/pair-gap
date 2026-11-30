@echo off
rem 더블클릭으로 자동매매를 켭니다. 설정은 config.jsonc, 키는 .env 에 넣습니다.
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules call npm install
call npm start
pause
