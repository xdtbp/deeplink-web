Option Explicit

' 在“启动”文件夹创建快捷方式，登录 Windows 后无窗口启动 deeplink-web
Dim shell, fso, root, startup, target, shortcut, shortcutPath
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

root = fso.GetParentFolderName(WScript.ScriptFullName)
target = fso.BuildPath(root, "start-hidden.vbs")
If Not fso.FileExists(target) Then
  MsgBox "找不到 start-hidden.vbs：" & target, 16, "deeplink-web"
  WScript.Quit 1
End If

startup = shell.SpecialFolders("Startup")
shortcutPath = fso.BuildPath(startup, "deeplink-web.lnk")
Set shortcut = shell.CreateShortcut(shortcutPath)
shortcut.TargetPath = "wscript.exe"
shortcut.Arguments = """" & target & """"
shortcut.WorkingDirectory = root
shortcut.WindowStyle = 7
shortcut.Description = "deeplink-web 无窗口启动"
shortcut.Save

MsgBox "已设置开机自启。" & vbCrLf & vbCrLf & _
       "启动方式：wscript.exe " & target & vbCrLf & _
       "快捷方式：" & shortcutPath, 64, "deeplink-web"
