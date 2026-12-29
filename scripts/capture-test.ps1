# Captures the primary screen to capture.png. With Wingman running, its bar
# must be on the monitor but absent from the image.
param([string]$Out = (Join-Path $PSScriptRoot '..\capture.png'))
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -Name Dpi -Namespace Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][Win32.Dpi]::SetProcessDPIAware() # otherwise scaled displays are cropped
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output "Saved $($b.Width)x$($b.Height) capture to $Out"
