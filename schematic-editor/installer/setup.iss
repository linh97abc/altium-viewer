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
; Claude or Antigravity may be running the former version.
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
; Its name before Gemini could be connected too.
Type: files; Name: "{autoprograms}\Connect Altium Schematic Editor to Claude.lnk"

[Files]
Source: "..\dist\{#Name}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Tasks]
Name: connect; Description: "Connect it to Claude Code, Claude Desktop and Antigravity (Gemini)"

[Icons]
; For a program that is installed later.
Name: "{autoprograms}\Connect Altium Schematic Editor to Claude or Gemini"; Filename: "{app}\{#Name}.exe"; Parameters: "--connect --wait"

[UninstallRun]
Filename: "{app}\{#Name}.exe"; Parameters: "--disconnect"; Flags: runhidden; RunOnceId: "disconnect"

[Code]
var
  Page: TOutputMsgMemoWizardPage;

procedure InitializeWizard;
begin
  Page := CreateOutputMsgMemoPage(wpInstalling, 'How to use it',
    'The editor has no window of its own: you tell Claude or Gemini what to change.', '', '');
end;

{ What the editor says about connecting to Claude and Antigravity. False when nothing got connected. }
function Connect(const Exe: String; var Report: String): Boolean;
var
  Output: TExecOutput;
  Code, I: Integer;
begin
  Result := False;
  Report := '';
  try
    if ExecAndCaptureOutput(Exe, '--connect', '', SW_HIDE, ewWaitUntilTerminated, Code, Output) then
    begin
      for I := 0 to GetArrayLength(Output.StdOut) - 1 do
        Report := Report + Output.StdOut[I] + #13#10;
      Result := Code = 0;
    end;
  except
    Log(GetExceptionMessage);
  end;
end;

function ByHand(const Exe: String): String;
var
  Escaped: String;
begin
  Escaped := Exe;
  StringChangeEx(Escaped, '\', '\\', True);
  Result :=
    'It is not connected yet. Install Claude Desktop, Claude Code or Antigravity, open it once, and then choose' + #13#10 +
    '"Connect Altium Schematic Editor to Claude or Gemini" in the Start menu.' + #13#10#13#10 +
    'Or do it by hand. For Claude Code, run this in a terminal:' + #13#10#13#10 +
    'claude mcp add -s user altium-edit "' + Exe + '"' + #13#10#13#10 +
    'For Antigravity (in .gemini\config\mcp_config.json in your user folder) and other programs that use MCP servers:' + #13#10#13#10 +
    '{ "mcpServers": { "altium-edit": { "command": "' + Escaped + '" } } }' + #13#10;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Exe, Report: String;
  Connected: Boolean;
begin
  if CurStep <> ssPostInstall then
    Exit;
  Exe := ExpandConstant('{app}\{#Name}.exe');
  Connected := False;
  if WizardIsTaskSelected('connect') then
  begin
    WizardForm.StatusLabel.Caption := 'Connecting to Claude and Antigravity...';
    Connected := Connect(Exe, Report);
    if Report <> '' then
      Report := Report + #13#10;
  end;
  if not Connected then
    Report := Report + ByHand(Exe) + #13#10;
  Page.RichEditViewer.Lines.Text := Report +
    'THEN ASK CLAUDE OR GEMINI, FOR EXAMPLE' + #13#10#13#10 +
    'Use altium-edit to open C:\Boards\Main.PrjPcb and pull PB13 of U6 up to 3V3 through 10k' + #13#10#13#10 +
    'Edits go to a copy of the project. Review it in Altium Designer before you let it write to the original.';
  Log(Page.RichEditViewer.Lines.Text);
end;
