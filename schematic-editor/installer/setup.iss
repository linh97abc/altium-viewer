; Inno Setup script for Windows. Run build.py first, then: iscc /DVersion=0.1.0 installer\setup.iss

#define Name "altium-schematic-editor"

[Setup]
AppId={{79A4A34B-E560-4FDE-8194-371C8BB83D7A}
AppName=Altium Schematic Editor
AppVersion={#Version}
AppPublisher=Altium Viewer
AppPublisherURL=https://github.com/linh97abc/altium-viewer
; Always the same folder and never as administrator: Altium Viewer looks for the editor there.
DefaultDirName={localappdata}\{#Name}
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Claude may be running the former version.
CloseApplications=force
RestartApplications=no
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\{#Name}.exe
OutputDir=..\dist
OutputBaseFilename={#Name}_{#Version}_x64-setup

[InstallDelete]
; Files of a former version that this one no longer has could be loaded by mistake.
Type: filesandordirs; Name: "{app}\_internal"
Type: filesandordirs; Name: "{app}\licenses"
Type: filesandordirs; Name: "{app}\source"

[Files]
Source: "..\dist\{#Name}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Code]
var
  Connect: TOutputMsgMemoWizardPage;

procedure InitializeWizard;
begin
  Connect := CreateOutputMsgMemoPage(wpInstalling, 'Connect Claude',
    'The editor has no window of its own: you tell Claude what to change.',
    'Do one of these once, then start a new conversation. You can select and copy the text.', '');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Exe, Escaped: String;
begin
  if CurStep <> ssPostInstall then
    Exit;
  Exe := ExpandConstant('{app}\{#Name}.exe');
  Escaped := Exe;
  StringChangeEx(Escaped, '\', '\\', True);
  Connect.RichEditViewer.Lines.Text :=
    'CLAUDE CODE' + #13#10 +
    'Run this command in a terminal:' + #13#10#13#10 +
    'claude mcp add -s user altium-edit "' + Exe + '"' + #13#10#13#10#13#10 +
    'CLAUDE DESKTOP' + #13#10 +
    'Open Settings > Developer > Edit Config. If the file is empty, put this in it, then restart Claude:' + #13#10#13#10 +
    '{ "mcpServers": { "altium-edit": { "command": "' + Escaped + '" } } }' + #13#10#13#10#13#10 +
    'THEN ASK, FOR EXAMPLE' + #13#10 +
    'Use altium-edit to open C:\Boards\Main.PrjPcb and pull PB13 of U6 up to 3V3 through 10k' + #13#10#13#10 +
    'Edits go to a copy of the project. Review it in Altium Designer before you let Claude write to the original.';
end;
