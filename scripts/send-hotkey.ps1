# Отправка глобального Ctrl+Alt+R через keybd_event (реальный системный ввод)
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class K {
    [DllImport("user32.dll")]
    public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);
}
'@

$VK_CONTROL = 0x11
$VK_MENU    = 0x12  # Alt
$VK_R       = 0x52
$KEYUP      = 0x2

[K]::keybd_event($VK_CONTROL, 0, 0, [UIntPtr]::Zero)
[K]::keybd_event($VK_MENU, 0, 0, [UIntPtr]::Zero)
[K]::keybd_event($VK_R, 0, 0, [UIntPtr]::Zero)
[K]::keybd_event($VK_R, 0, $KEYUP, [UIntPtr]::Zero)
[K]::keybd_event($VK_MENU, 0, $KEYUP, [UIntPtr]::Zero)
[K]::keybd_event($VK_CONTROL, 0, $KEYUP, [UIntPtr]::Zero)
Write-Host "Ctrl+Alt+R sent"
