#ifndef AppVersion
  #define AppVersion "4.10.0"
#endif
#ifndef AppBuild
  #define AppBuild "202612151"
#endif
#ifndef StageDir
  #define StageDir "dist\stage"
#endif
#ifndef OutputDir
  #define OutputDir "dist"
#endif

[Setup]
AppId={{8D6B4A7E-42C9-4F03-9C4F-77F5D8A9E517}
AppName=Ownward
AppVersion={#AppVersion}
AppVerName=Ownward {#AppVersion}
AppPublisher=Tis Wu
AppPublisherURL=https://whtis.github.io/ownward/
AppSupportURL=https://github.com/whtis/ownward
AppUpdatesURL=https://whtis.github.io/ownward/
DefaultDirName={localappdata}\Programs\Ownward
DefaultGroupName=Ownward
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=Ownward-Windows-x64-Setup
SetupIconFile=icons\icon.ico
UninstallDisplayIcon={app}\Ownward.exe
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
ChangesEnvironment=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
Name: "autostart"; Description: "Start Ownward in system tray when Windows logs on"; Flags: checkedonce

[Files]
Source: "{#StageDir}\Ownward.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\ownward-updater-helper.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\bin\*"; DestDir: "{app}\bin"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\resources\*"; DestDir: "{app}\resources"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Ownward"; Filename: "{app}\Ownward.exe"
Name: "{autodesktop}\Ownward"; Filename: "{app}\Ownward.exe"; Tasks: desktopicon

[Registry]
; User-level ownward:// deep-link protocol
Root: HKCU; Subkey: "Software\Classes\ownward"; ValueType: string; ValueName: ""; ValueData: "URL:Ownward Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\ownward"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\ownward\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\Ownward.exe"",0"
Root: HKCU; Subkey: "Software\Classes\ownward\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Ownward.exe"" ""%1"""
; Optional logon autostart (--minimized in tray)
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Ownward"; ValueData: """{app}\Ownward.exe"" --minimized"; Tasks: autostart; Flags: uninsdeletevalue

[Run]
Filename: "{app}\Ownward.exe"; Description: "Launch Ownward"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebView2ClientGuid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function IsWebView2Installed(): Boolean;
var
  Ver: String;
begin
  Result :=
    (RegQueryStringValue(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2ClientGuid, 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0')) or
    (RegQueryStringValue(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2ClientGuid, 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0')) or
    (RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\' + WebView2ClientGuid, 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0'));
end;

procedure StopExistingOwnwardInAppDir();
var
  ExistingExe: String;
  PsCmd: String;
  ResultCode: Integer;
begin
  ExistingExe := ExpandConstant('{app}\Ownward.exe');
  if FileExists(ExistingExe) then
  begin
    Exec(ExistingExe, '--quit', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(800);
  end;
  // Path-scoped cleanup: ONLY stop Ownward.exe / bun.exe whose ExecutablePath starts with the install directory
  PsCmd :=
    '$app = [IO.Path]::GetFullPath(''' + ExpandConstant('{app}') + ''').TrimEnd(''\'') + ''\''; ' +
    'Get-CimInstance Win32_Process -Filter "Name=''Ownward.exe'' OR Name=''bun.exe''" -ErrorAction SilentlyContinue | ' +
    'Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($app, [StringComparison]::OrdinalIgnoreCase) } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  Exec('powershell.exe', '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + PsCmd + '"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Bootstrapper: String;
  ResultCode: Integer;
begin
  Result := '';
  StopExistingOwnwardInAppDir();
  if not IsWebView2Installed() then
  begin
    Bootstrapper := ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe');
    Exec(
      'powershell.exe',
      '-NoProfile -NonInteractive -WindowStyle Hidden -Command "Invoke-WebRequest -Uri ''https://go.microsoft.com/fwlink/p/?LinkId=2124703'' -OutFile ''' + Bootstrapper + ''' -UseBasicParsing"',
      '',
      SW_HIDE,
      ewWaitUntilTerminated,
      ResultCode
    );
    if FileExists(Bootstrapper) then
      Exec(Bootstrapper, '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
end;

procedure AddUserPathEntry(Entry: String);
var
  CurrentPath: String;
begin
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', CurrentPath) then
    CurrentPath := '';
  if Pos(';' + Uppercase(Entry) + ';', ';' + Uppercase(CurrentPath) + ';') = 0 then
  begin
    if (CurrentPath <> '') and (CurrentPath[Length(CurrentPath)] <> ';') then
      CurrentPath := CurrentPath + ';';
    CurrentPath := CurrentPath + Entry;
    RegWriteExpandStringValue(HKCU, 'Environment', 'Path', CurrentPath);
  end;
end;

procedure RemoveUserPathEntry(Entry: String);
var
  CurrentPath, Token, Rest, OutPath: String;
  P: Integer;
begin
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', CurrentPath) then
    Exit;
  Rest := CurrentPath;
  OutPath := '';
  while Rest <> '' do
  begin
    P := Pos(';', Rest);
    if P > 0 then
    begin
      Token := Copy(Rest, 1, P - 1);
      Delete(Rest, 1, P);
    end
    else
    begin
      Token := Rest;
      Rest := '';
    end;
    if (Token <> '') and (Uppercase(Token) <> Uppercase(Entry)) then
    begin
      if OutPath <> '' then OutPath := OutPath + ';';
      OutPath := OutPath + Token;
    end;
  end;
  RegWriteExpandStringValue(HKCU, 'Environment', 'Path', OutPath);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    AddUserPathEntry(ExpandConstant('{app}\bin'));
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    StopExistingOwnwardInAppDir();
    RemoveUserPathEntry(ExpandConstant('{app}\bin'));
  end;
end;
