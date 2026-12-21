; 书签管家 · Windows 原生自动更新助手安装器（Inno Setup 6）
; 免管理员权限安装至当前用户目录，自动静默注册 Chrome / Edge Native Messaging Host

#ifndef AppVersion
  #define AppVersion "1.1.0"
#endif
#ifndef SourceExe
  #define SourceExe "..\dist-updater\bookmark-manager-updater-windows-amd64.exe"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist-updater"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "BookmarkManager-Updater-Setup-1.1.0-windows-x64"
#endif

[Setup]
AppId={{D6E92B4A-7C12-4A9F-B943-8F34E2E17B05}
AppName=书签管家原生更新助手
AppVersion={#AppVersion}
AppPublisher=Bookmark Manager
AppPublisherURL=https://github.com/cfdywds/chrome-bookmark-manager
DefaultDirName={localappdata}\Programs\BookmarkManagerUpdater
DefaultGroupName=书签管家更新助手
DisableDirPage=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=书签管家原生更新助手

[Files]
Source: "{#SourceExe}"; DestDir: "{app}"; DestName: "bookmark-manager-updater.exe"; Flags: ignoreversion

[Run]
Filename: "{app}\bookmark-manager-updater.exe"; Parameters: "--register"; Flags: runhidden waituntilterminated; StatusMsg: "正在注册 Chrome / Edge 原生自动更新通道…"

[UninstallRun]
Filename: "{app}\bookmark-manager-updater.exe"; Parameters: "--unregister"; Flags: runhidden waituntilterminated; RunOnceId: "UnregisterBookmarkManagerUpdater"
