@echo off
setlocal
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
set "WEBEXT=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\System.Web.Extensions.dll"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%WEBEXT%" set "WEBEXT=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\System.Web.Extensions.dll"
if not exist "%CSC%" (
  echo csc.exe not found. Install .NET Framework 4.x first.
  exit /b 1
)

"%CSC%" /nologo /target:winexe /platform:anycpu /optimize+ /codepage:65001 ^
  /out:"%~dp0pili-launch.exe" ^
  /reference:System.dll ^
  /reference:"%WEBEXT%" ^
  /reference:System.Windows.Forms.dll ^
  "%~dp0pili-launch.cs"
if errorlevel 1 exit /b 1
echo Built: %~dp0pili-launch.exe
