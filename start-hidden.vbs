Option Explicit

' 无窗口启动：VBS 以隐藏窗口调用 start-hidden.bat，日志写入 logs\web.log
Dim shell, fso, root, bat, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

root = fso.GetParentFolderName(WScript.ScriptFullName)
bat = fso.BuildPath(root, "start-hidden.bat")
If Not fso.FileExists(bat) Then
  MsgBox "找不到 start-hidden.bat：" & bat, 16, "deeplink-web"
  WScript.Quit 1
End If

shell.CurrentDirectory = root
command = "cmd.exe /c """ & bat & """"
shell.Run command, 0, False
