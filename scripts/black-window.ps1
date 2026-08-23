# Полноэкранное чёрное окно поверх всего на N секунд (для теста отсутствия курсора в записи)
param([int]$Seconds = 12)

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName System.Windows.Forms

$win = New-Object System.Windows.Window
$win.WindowStyle = 'None'
$win.AllowsTransparency = $false
$win.Background = 'Black'
$win.Topmost = $true
$win.ShowInTaskbar = $false
$win.ShowActivated = $false
$win.Width = [System.Windows.SystemParameters]::PrimaryScreenWidth
$win.Height = [System.Windows.SystemParameters]::PrimaryScreenHeight
$win.Left = 0
$win.Top = 0

# Белый квадрат в левом верхнем углу — маркер ориентации кадров
$canvas = New-Object System.Windows.Controls.Canvas
$rect = New-Object System.Windows.Shapes.Rectangle
$rect.Width = 120
$rect.Height = 120
$rect.Fill = 'White'
[System.Windows.Controls.Canvas]::SetLeft($rect, 0)
[System.Windows.Controls.Canvas]::SetTop($rect, 0)
$canvas.Children.Add($rect) | Out-Null
$win.Content = $canvas

Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class CursorPos {
    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int x, int y);
}
'@

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(500)
$script:ticks = 0
$timer.Add_Tick({
    $script:ticks++
    # курсор в центр известной области
    [CursorPos]::SetCursorPos(500, 500) | Out-Null
    if ($script:ticks -ge ($Seconds * 2)) {
        $timer.Stop()
        $win.Close()
        [System.Windows.Application]::Current.Shutdown()
    }
})

$win.Add_ContentRendered({ $timer.Start() })
$app = New-Object System.Windows.Application
$app.Run($win) | Out-Null
