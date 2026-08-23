# Тест записи: настоящие события мыши через mouse_event (видны LL-хукам),
# клики в известных точках экрана 1920x1080
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class MouseUtil2 {
    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, System.UIntPtr dwExtraInfo);
}
'@

# MOUSEEVENTF_MOVE=0x01, ABSOLUTE=0x8000, LEFTDOWN=0x02, LEFTUP=0x04
# Абсолютные координаты нормализуются в 0..65535 относительно экрана 1920x1080
function Move-To([int]$x, [int]$y) {
    $dx = [uint32](($x * 65535) / 1920)
    $dy = [uint32](($y * 65535) / 1080)
    [MouseUtil2]::mouse_event(0x8001, $dx, $dy, 0, [UIntPtr]::Zero)
}

function Click-At([int]$x, [int]$y) {
    Move-To $x $y
    Start-Sleep -Milliseconds 450
    [MouseUtil2]::mouse_event(0x02, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [MouseUtil2]::mouse_event(0x04, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 700
}

Click-At 960 540
Start-Sleep -Milliseconds 1500
Click-At 400 300
Start-Sleep -Milliseconds 1500
Click-At 1500 800
Start-Sleep -Milliseconds 800
Write-Host "clicks done"
