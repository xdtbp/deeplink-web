Option Explicit

Dim shell, fso, startup, shortcutPath
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

startup = shell.SpecialFolders("Startup")
shortcutPath = fso.BuildPath(startup, "大肥鱼 Web.lnk")
If fso.FileExists(shortcutPath) Then
  fso.DeleteFile shortcutPath, True
  MsgBox "已取消开机自启。", 64, "大肥鱼 Web"
Else
  MsgBox "没有找到开机自启快捷方式。", 48, "大肥鱼 Web"
End If
