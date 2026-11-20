$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$address = [System.Net.IPAddress]::Parse('127.0.0.1')
$port = 8000
$listener = [System.Net.Sockets.TcpListener]::new($address, $port)

function Get-ContentType([string]$path) {
    switch ([System.IO.Path]::GetExtension($path).ToLowerInvariant()) {
        '.html' { 'text/html; charset=utf-8' }
        '.js'   { 'text/javascript; charset=utf-8' }
        '.css'  { 'text/css; charset=utf-8' }
        '.json' { 'application/json; charset=utf-8' }
        '.svg'  { 'image/svg+xml' }
        '.png'  { 'image/png' }
        '.jpg'  { 'image/jpeg' }
        '.jpeg' { 'image/jpeg' }
        '.ico'  { 'image/x-icon' }
        default { 'application/octet-stream' }
    }
}

try {
    $listener.Start()
    Write-Host "PuriCare Mini Web 已啟動：http://localhost:$port" -ForegroundColor Green
    Write-Host '請保持此視窗開啟。按 Ctrl+C 可停止伺服器。'
    Start-Process "http://localhost:$port/"

    while ($true) {
        $client = $listener.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
            $requestLine = $reader.ReadLine()
            if ([string]::IsNullOrWhiteSpace($requestLine)) { $client.Close(); continue }
            while (($header = $reader.ReadLine()) -ne $null -and $header -ne '') { }

            $parts = $requestLine.Split(' ')
            $method = $parts[0]
            $urlPath = if ($parts.Length -ge 2) { [System.Uri]::UnescapeDataString(([string]$parts[1]).Split('?')[0]) } else { '/' }
            if ($method -ne 'GET' -and $method -ne 'HEAD') {
                $status = '405 Method Not Allowed'
                $body = [System.Text.Encoding]::UTF8.GetBytes('Method Not Allowed')
                $contentType = 'text/plain; charset=utf-8'
            } else {
                if ($urlPath -eq '/') { $urlPath = '/index.html' }
                $relative = $urlPath.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
                $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $relative))
                if (-not $filePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
                    $status = '404 Not Found'
                    $body = [System.Text.Encoding]::UTF8.GetBytes('Not Found')
                    $contentType = 'text/plain; charset=utf-8'
                } else {
                    $status = '200 OK'
                    $body = [System.IO.File]::ReadAllBytes($filePath)
                    $contentType = Get-ContentType $filePath
                }
            }

            $length = $body.Length
            $head = "HTTP/1.1 $status`r`nContent-Type: $contentType`r`nContent-Length: $length`r`nConnection: close`r`nCache-Control: no-store`r`n`r`n"
            $headBytes = [System.Text.Encoding]::ASCII.GetBytes($head)
            $stream.Write($headBytes, 0, $headBytes.Length)
            if ($method -ne 'HEAD' -and $body.Length -gt 0) { $stream.Write($body, 0, $body.Length) }
            $stream.Flush()
            $reader.Dispose()
        } catch {
            Write-Host "處理瀏覽器請求時發生錯誤：$($_.Exception.Message)" -ForegroundColor Yellow
        } finally {
            $client.Close()
        }
    }
} catch [System.Net.Sockets.SocketException] {
    Write-Host "無法啟動連接埠 $port。可能已被其他程式使用。" -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
} catch {
    Write-Host '伺服器發生未預期錯誤：' -ForegroundColor Red
    Write-Host ($_ | Out-String) -ForegroundColor Red
} finally {
    if ($listener -and $listener.Server.IsBound) { $listener.Stop() }
}
