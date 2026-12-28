# Local OBd resource for Windows PowerShell 5.1. No remote script or command.
param([string]$Binary, [string]$Origin, [string]$Socket, [string]$Fingerprint, [switch]$Elevated)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = "$PSHOME\Modules"
if ($Socket -cnotmatch '^\\\\\.\\pipe\\obd-[a-f0-9]{48}\z' -or $Fingerprint -cnotmatch '^[a-f0-9]{64}\z' -or
    $Origin -cnotmatch '^https?://[a-zA-Z0-9.:\[\]-]+\z' -or $Binary -match '["\r\n]') { exit 17 }
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    if ($Elevated) { exit 14 }
    # -File and quoted literal paths, never -Command or a generated script block.
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{0}" "{1}" "{2}" "{3}" "{4}" -Elevated' -f $PSCommandPath, $Binary, $Origin, $Socket, $Fingerprint
    try {
        $child = Start-Process "$PSHOME\powershell.exe" -Verb RunAs -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
        exit $child.ExitCode
    } catch { exit 14 }
}

# Local named pipe only. A non-elevated main process must not be able to
# impersonate the elevated client. Only the controller public identity and a
# node id travel back to this script, not executable input or the user's login.
function Local-Post([string]$Route, [string]$Body) {
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $Socket.Substring(9), 'InOut', 'None', 'Anonymous')
    try {
        $pipe.Connect(8000)
        $bytes = [Text.Encoding]::UTF8.GetBytes($Body)
        $header = "POST /$Route HTTP/1.1`r`nHost: localhost`r`nConnection: close`r`nContent-Length: $($bytes.Length)`r`n`r`n"
        $head = [Text.Encoding]::ASCII.GetBytes($header)
        $pipe.Write($head, 0, $head.Length)
        $pipe.Write($bytes, 0, $bytes.Length)
        $pipe.Flush()
        $reader = [IO.StreamReader]::new($pipe, [Text.Encoding]::ASCII)
        if ($reader.ReadLine() -notmatch '^HTTP/1.1 200 ') { exit 16 }
        $length = 0
        while ($line = $reader.ReadLine()) {
            if ($line -match '^Content-Length: (\d+)$') { $length = [int]$Matches[1] }
        }
        if ($length -lt 1 -or $length -gt 256) { exit 16 }
        $chars = [char[]]::new($length)
        if ($reader.ReadBlock($chars, 0, $length) -ne $length) { exit 16 }
        return (-join $chars)
    } catch { exit 16 } finally { $pipe.Dispose() }
}

# ProgramData allows unprivileged directory creation. Reject foreign owners,
# reparse points and writable ACLs instead of taking over or deleting anything.
function Check-Path([string]$Path, [bool]$Folder, [bool]$Private = $false) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -Force -LiteralPath $Path
    if ($item.PSIsContainer -ne $Folder -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 12 }
    $acl = Get-Acl -LiteralPath $Path
    $trusted = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { exit 12 }
    $write = [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
            -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and ($Private -or ($rule.FileSystemRights -band $write))) { exit 12 }
    }
}
function Ensure-Data([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
        [void][IO.Directory]::CreateDirectory($Path, $acl)
    }
    Check-Path $Path $true $true
}
function Publish-Text([string]$Path, [string]$Text) {
    $tmp = Join-Path $dir ('.obd.' + [Guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($tmp, $Text, [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($tmp, $Path) # fails on an existing destination
    } finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
}
function Get-Proof([string]$Path, [bool]$Resume) {
    $arguments = @('pair-check','--config',$Path,'--origin',$Origin,'--fingerprint',$Fingerprint,'--challenge',$challenge)
    if ($Resume) { $arguments += @('--pending',$pending) }
    $output = & $Binary @arguments
    if ($LASTEXITCODE -ne 0 -or -not $output) { exit 11 }
    return [string]$output
}

try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $base = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'OpenBear'
    $dir = Join-Path $base 'node'
    $config = Join-Path $dir 'config.json'
    $pending = Join-Path $dir '.obd-pending'
    $program = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'OpenBear'
    $exe = Join-Path $program 'openbear-node.exe'
    $name = 'openbear-node'
    Check-Path $base $true $true
    Check-Path $dir $true $true
    Check-Path $config $false $true
    Check-Path $pending $false $true
    $key, $challenge = (Local-Post 'identity' '') -split ' '
    if ($key -cnotmatch '^[a-zA-Z0-9+/]{43}=\z' -or $challenge -cnotmatch '^[a-f0-9]{64}\z') { exit 16 }
    $installed = [IO.File]::Exists($config)
    $resume = [IO.File]::Exists($pending)
    if ($installed -and -not $resume) {
        [void](Local-Post 'proof' (Get-Proof $config $false))
        exit 0
    }
    Check-Path $program $true
    Check-Path $exe $false
    $service = Get-Service -Name $name -ErrorAction SilentlyContinue
    if (-not $installed -and ($service -or [IO.File]::Exists($exe) -or (Test-Path -LiteralPath "$config.tmp"))) { exit 12 }
    Ensure-Data $base
    Ensure-Data $dir
    if (-not $resume) {
        $seed = [byte[]]::new(32)
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($seed) } finally { $rng.Dispose() }
        $draft = @{url=$Origin; controllerKey=$key; nodeId='obd-pending'; privateKey=[Convert]::ToBase64String($seed);
                   capabilities=@{exec=$true;terminal=$true;browser=$true}}
        Publish-Text $pending ($draft | ConvertTo-Json -Compress)
    }
    $file = if ($installed) { $config } else { $pending }
    $node = Local-Post 'proof' (Get-Proof $file $true)
    if ($node -cnotmatch '^[a-zA-Z0-9_-]{1,128}\z') { exit 16 }
    if (-not $installed) {
        $draft = [IO.File]::ReadAllText($pending) | ConvertFrom-Json
        $draft.nodeId = $node
        Publish-Text $config ($draft | ConvertTo-Json -Compress)
    }
    if ([IO.File]::Exists($exe)) {
        if ((Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash -LiteralPath $Binary).Hash) { exit 12 }
    } else {
        [void][IO.Directory]::CreateDirectory($program)
        Check-Path $program $true
        $tmp = Join-Path $program ('.obd.' + [Guid]::NewGuid().ToString('N'))
        try {
            [IO.File]::Copy($Binary, $tmp, $false)
            [IO.File]::Move($tmp, $exe)
        } finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
    }
    $line = '"' + $exe + '" run --config "' + $config + '"'
    if ($service) {
        $existing = Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$name"
        if ($existing.ImagePath -ne $line -or $existing.Start -ne 2 -or $existing.ObjectName -ne 'LocalSystem') { exit 12 }
    } else {
        New-Service -Name $name -BinaryPathName $line -DisplayName 'OpenBear Node' -Description 'Connects this machine to an OpenBear controller.' -StartupType Automatic | Out-Null
    }
    $sc = Join-Path ([Environment]::SystemDirectory) 'sc.exe'
    & $sc failure $name reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 15 }
    & $sc failureflag $name 1 | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 15 }
    if ((Get-Service $name).Status -ne 'Running') { Start-Service $name }
    [IO.File]::Delete($pending)
    exit 0
} catch { exit 15 }
