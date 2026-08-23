# Полноэкранное чёрное WinForms-окно с белым квадратом в левом верхнем углу
param([int]$Seconds = 16)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class CursorUtil {
    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int x, int y);
}
'@

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.BackColor = [System.Drawing.Color]::Black
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.StartPosition = 'Manual'
$form.Bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

$form.Add_Paint({
    param($sender, $e)
    $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $e.Graphics.FillRectangle($brush, 0, 0, 120, 120)
    $brush.Dispose()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $Seconds * 1000
$timer.Add_Tick({
    $timer.Stop()
    $form.Close()
})
$form.Add_Shown({
    [CursorUtil]::SetCursorPos(500, 500) | Out-Null
    $timer.Start()
})

[System.Windows.Forms.Application]::Run($form)
