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
    Write-Host '伺服器執行中；按 Ctrl+C 可停止。'
    Start-Process "http://localhost:$port/"

    # Use Pending() polling rather than blocking indefinitely in AcceptTcpClient().
    # This lets PowerShell process Ctrl+C promptly.
    while ($true) {
        if (-not $listener.Pending()) {
            Start-Sleep -Milliseconds 100
            continue
        }

        $client = $listener.AcceptTcpClient()
        $reader = $null
        try {
            $stream = $client.GetStream()
            $reader = [System.IO.StreamReader]::new(
                $stream, [System.Text.Encoding]::ASCII, $false, 1024, $true
            )
            $requestLine = $reader.ReadLine()
            if ([string]::IsNullOrWhiteSpace($requestLine)) { continue }

            while (($header = $reader.ReadLine()) -ne $null -and $header -ne '') { }

            $parts = $requestLine.Split(' ')
            $method = $parts[0]
            $urlPath = if ($parts.Length -ge 2) {
                [System.Uri]::UnescapeDataString(([string]$parts[1]).Split('?')[0])
            } else { '/' }

            if ($method -ne 'GET' -and $method -ne 'HEAD') {
                $status = '405 Method Not Allowed'
                $body = [System.Text.Encoding]::UTF8.GetBytes('Method Not Allowed')
                $contentType = 'text/plain; charset=utf-8'
            } else {
                if ($urlPath -eq '/') { $urlPath = '/index.html' }
                $relative = $urlPath.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
                $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $relative))

                # Include a directory separator in the prefix check to prevent path-prefix traversal.
                $rootPrefix = $root.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
                if (
                    -not $filePath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -and
                    $filePath -ne (Join-Path $root 'index.html')
                ) {
                    $status = '404 Not Found'
                    $body = [System.Text.Encoding]::UTF8.GetBytes('Not Found')
                    $contentType = 'text/plain; charset=utf-8'
                } elseif (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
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
            $responseHead = "HTTP/1.1 $status`r`nContent-Type: $contentType`r`nContent-Length: $length`r`nConnection: close`r`nCache-Control: no-store`r`n`r`n"
            $headBytes = [System.Text.Encoding]::ASCII.GetBytes($responseHead)
            $stream.Write($headBytes, 0, $headBytes.Length)
            if ($method -ne 'HEAD' -and $body.Length -gt 0) {
                $stream.Write($body, 0, $body.Length)
            }
            $stream.Flush()
        } catch {
            Write-Host "處理瀏覽器請求時發生錯誤：$($_.Exception.Message)" -ForegroundColor Yellow
        } finally {
            if ($reader) { $reader.Dispose() }
            $client.Close()
        }
    }
} catch [System.Net.Sockets.SocketException] {
    Write-Host "無法啟動連接埠 $port。可能已被其他程式使用。" -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
} catch {
    # Ctrl+C interrupts the running PowerShell pipeline. The finally block below
    # still stops the listener; avoid printing a scary error for normal shutdown.
    if ($_.Exception -and $_.Exception.Message -notmatch 'PipelineStopped|操作已被使用者取消|operation was canceled') {
        Write-Host '伺服器發生未預期錯誤：' -ForegroundColor Red
        Write-Host ($_ | Out-String) -ForegroundColor Red
    }
} finally {
    if ($listener) {
        try { $listener.Stop() } catch {}
    }
    Write-Host 'PuriCare Mini Web 伺服器已停止。' -ForegroundColor Yellow
}
