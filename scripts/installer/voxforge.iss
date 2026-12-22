; VoxForge Inno Setup Installer Script
; Produces: VoxForge_Setup_x64.exe
; Requires Inno Setup 6.x: https://jrsoftware.org/isinfo.php

#define MyAppName "VoxForge"
#define MyAppVersion "0.13.5"
#define MyAppPublisher "VoxForge Contributors"
#define MyAppURL "https://github.com/AMG555/VoxForge"
#define MyAppExeName "voxforge-desktop.exe"
#define MyCliExeName "voxforge.exe"
#define MyAppDescription "Neural Speech Studio"

[Setup]
AppId={{F7A3B2C1-4D5E-4F6A-B7C8-D9E0A1B2C3D4}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
LicenseFile=..\..\LICENSE
OutputDir=..\..\dist
OutputBaseFilename=VoxForge_Setup_x64
SetupIconFile=..\..\assets\voxforge.ico
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
DisableWelcomePage=no
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName} {#MyAppVersion}
VersionInfoVersion={#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppDescription}
VersionInfoProductName={#MyAppName}
MinVersion=10.0
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
; Binaries are copied to dist/ by the packaging step before Inno Setup runs
Source: "..\..\dist\voxforge-desktop.exe"; DestDir: "{app}"; DestName: "{#MyAppExeName}"; Flags: ignoreversion
Source: "..\..\dist\voxforge.exe"; DestDir: "{app}"; DestName: "{#MyCliExeName}"; Flags: ignoreversion
Source: "..\..\assets\voxforge.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\THIRD_PARTY_LICENSES.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\scripts\neural_sidecar.py"; DestDir: "{app}\scripts"; Flags: ignoreversion

[Icons]
; Start Menu
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\voxforge.ico"; Comment: "Launch VoxForge Neural Speech Studio"
Name: "{group}\{#MyAppName} (Web Browser Mode)"; Filename: "{app}\{#MyCliExeName}"; Parameters: "serve --open"; IconFilename: "{app}\voxforge.ico"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"

; Desktop
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\voxforge.ico"; Comment: "Launch VoxForge Neural Speech Studio"; Tasks: desktopicon

[Run]
; Open the native desktop studio right after install
Filename: "{app}\{#MyAppExeName}"; Description: "Launch {#MyAppName} Studio now"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{userappdata}\VoxForge\logs"
