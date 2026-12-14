@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
set "BUN_EXE=%SCRIPT_DIR%\bun.exe"

if exist "%BUN_EXE%" (
  if not defined OWNWARD_CONFIG_ROOT set "OWNWARD_CONFIG_ROOT=%LOCALAPPDATA%\Ownward"
  if not defined OWNWARD_DATA_ROOT set "OWNWARD_DATA_ROOT=%LOCALAPPDATA%\Ownward\data"
  if exist "%LOCALAPPDATA%\Ownward\current.json" (
    for /f "usebackq delims=" %%R in (`"%BUN_EXE%" -e "try{const p=require('fs').readFileSync(process.env.LOCALAPPDATA+'\\Ownward\\current.json','utf8');const j=JSON.parse(p);if(j.releaseDir)process.stdout.write(j.releaseDir)}catch{}"`) do (
      if exist "%%~R\src\cli.ts" (
        "%BUN_EXE%" "%%~R\src\cli.ts" %*
        exit /b %ERRORLEVEL%
      )
    )
  )
  if exist "%SCRIPT_DIR%\..\resources\runtime-template\src\cli.ts" (
    "%BUN_EXE%" "%SCRIPT_DIR%\..\resources\runtime-template\src\cli.ts" %*
    exit /b %ERRORLEVEL%
  )
) else (
  set "BUN_EXE=bun"
)

"%BUN_EXE%" "%SCRIPT_DIR%\..\src\cli.ts" %*
exit /b %ERRORLEVEL%
