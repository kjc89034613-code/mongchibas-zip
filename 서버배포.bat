@echo off
chcp 65001 > nul
cd /d "%~dp0"
echo [1/2] GitHub에서 새 코드 받는 중...
git pull
echo.
echo [2/2] 서버(Firebase)에 올리는 중... 1~3분 걸려요
call firebase deploy --only functions
echo.
echo 끝났어요. 위에 "Deploy complete!" 가 보이면 성공입니다.
pause
