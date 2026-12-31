#!/usr/bin/env pwsh
# Canonical MangoStudio installer for Windows. Published as a release asset on
# both channels and hosted at
# https://github.com/juliopolycarpo/mangostudio/releases/latest/download/install.ps1.
# The hub binary also embeds this file verbatim (see
# apps/api/src/modules/updates/infrastructure/embedded-installers.ts) and runs
# it locally for an upgrade, -Use, -Prune, and -Uninstall.
#
# This script is the only thing that writes the install layout under
# MANGOSTUDIO_INSTALL_DIR. Forward-compatibility rule: an older binary's
# embedded copy of this script may install a release newer than itself, so a
# script must never delete or rewrite anything it does not recognise in the
# root — unknown files stay untouched, and rewriting install-origin.json
# carries over every property this build does not know, unchanged.
param(
  [string]$Version,
  [switch]$Canary,
  [string]$Local,
  [string]$Use,
  [switch]$Rollback,
  [switch]$Prune,
  [switch]$Uninstall,
  [switch]$Help
)

# Windows PowerShell 5.1 does not auto-load System.Net.Http, which is used for
# resolving the latest GitHub Release redirect below. PowerShell 7 already has
# it loaded; this is a harmless no-op there.
Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = 'juliopolycarpo/mangostudio'
$GitHubBase = "https://github.com/$Repo"
$GitHubApi = "https://api.github.com/repos/$Repo"

# Keys install-origin.json may carry. Anything else found on disk is an
# unknown property and is carried over verbatim by Save-OriginRecord/Save-PruneRecord.
$OriginKnownKeys = @(
  'origin', 'channel', 'version', 'previousVersion', 'sourceSha',
  'installedAt', 'source', 'binDir', 'prunePending'
)

function Show-Usage {
  Write-Host 'Usage: install.ps1 [flags]'
  Write-Host ''
  Write-Host 'Installs MangoStudio into %LOCALAPPDATA%\mangostudio\<version>\.'
  Write-Host 'Creates %LOCALAPPDATA%\mangostudio\bin\mangostudio.cmd and adds that bin'
  Write-Host 'directory to the user PATH.'
  Write-Host ''
  Write-Host 'Flags:'
  Write-Host '  -Version <x.y.z>  Install a specific version (stable or pre-release, e.g. 0.2.0-rc.1)'
  Write-Host '  -Canary           Install the rolling canary pre-release'
  Write-Host '  -Local <archive>  Install from a local archive (.zip release archive or .tgz npm tarball)'
  Write-Host '  -Use <version>    Point at an already installed version without downloading'
  Write-Host '  -Rollback         Point at the version that was current before the last switch'
  Write-Host '  -Prune            Remove installed versions other than current, previous and running ones'
  Write-Host '  -Uninstall        Remove the installed versions, the installer''s own files, the .cmd shim and'
  Write-Host '                    the user PATH entry; an install root or bin directory with other files'
  Write-Host '                    in it stays, and so does the PATH entry of that bin directory'
  Write-Host '  -Help             Show this help message'
  Write-Host ''
  Write-Host 'Environment:'
  Write-Host '  MANGOSTUDIO_VERSION         Install a specific version instead of latest (-Version wins)'
  Write-Host '  MANGOSTUDIO_INSTALL_DIR     Override the versioned install root'
  Write-Host '  MANGOSTUDIO_BIN_DIR         Override the user bin directory'
  Write-Host '  MANGOSTUDIO_INSTALL_ORIGIN  Set to "upgrade" when the hub itself runs this script'
  Write-Host '  MANGOSTUDIO_INSTALL_LOCK_TIMEOUT'
  Write-Host '                              Seconds to wait for another installer or launcher of the same'
  Write-Host '                              version before giving up (e.g. 30 or 0.5, default 3600)'
  Write-Host '  GITHUB_TOKEN                Authenticates api.github.com requests (GH_TOKEN if unset); raises the'
  Write-Host '                              rate limit. Release downloads never receive it.'
}

function Fail([string]$Message) {
  throw $Message
}

function Normalize-Version([string]$Version) {
  $normalized = $Version.Trim() -replace '^v', ''
  if ($normalized.Length -eq 0) { Fail 'version is empty' }
  return $normalized
}

function Get-Platform {
  $arch = if ($env:PROCESSOR_ARCHITEW6432) {
    $env:PROCESSOR_ARCHITEW6432
  } else {
    $env:PROCESSOR_ARCHITECTURE
  }

  if ($arch -in @('AMD64', 'x86_64')) { return 'windows-x64' }
  if ($arch -eq 'ARM64') { return 'windows-arm64' }
  Fail "unsupported architecture: $arch"
}

function Resolve-LatestVersion {
  $handler = [System.Net.Http.HttpClientHandler]::new()
  $handler.AllowAutoRedirect = $false
  $client = [System.Net.Http.HttpClient]::new($handler)

  try {
    $response = $client.GetAsync("$GitHubBase/releases/latest").GetAwaiter().GetResult()
    $location = $response.Headers.Location
    if ($null -eq $location) { Fail 'latest release redirect did not include a Location header' }
    return Normalize-Version (($location.ToString() -split '/')[-1])
  } finally {
    $client.Dispose()
    $handler.Dispose()
  }
}

function Get-VersionFromLocalArchive([string]$Archive, [string]$Platform) {
  $name = [System.IO.Path]::GetFileName($Archive)
  $pattern = "^mangostudio-(.+)-$([regex]::Escape($Platform))\.zip$"
  $match = [regex]::Match($name, $pattern)
  if (-not $match.Success) { Fail "local archive does not match ${Platform}: $name" }
  return Normalize-Version $match.Groups[1].Value
}

# Time limits for a web cmdlet, to splat onto it. Without them a server that
# stops answering holds the installer for good. Neither limits the whole
# transfer, so a slow download that keeps moving finishes. -TimeoutSec is the
# wait for the response to start. PowerShell 7.4 added the longest silence
# inside the body; Windows PowerShell 5.1 already gives up on one after 300 s.
function Get-WebTimeouts([string]$Cmdlet) {
  $limits = @{ TimeoutSec = 60 }
  if ((Get-Command $Cmdlet).Parameters.ContainsKey('OperationTimeoutSeconds')) {
    $limits.OperationTimeoutSeconds = 60
  }
  return $limits
}

function Save-Url([string]$Url, [string]$Path) {
  $limits = Get-WebTimeouts 'Invoke-WebRequest'
  Invoke-WebRequest -Uri $Url -OutFile $Path -UseBasicParsing @limits
}

function Find-Checksum([string]$ManifestPath, [string]$AssetName) {
  foreach ($line in Get-Content $ManifestPath) {
    # Keep in lockstep with archive-assets.ts, verify-checksum.ts, the Cargo launcher,
    # and install.sh; see scripts/tests/support/SHA256SUMS.sample.
    if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+)$' -and $Matches[2] -eq $AssetName) {
      return $Matches[1].ToLowerInvariant()
    }
  }

  Fail "SHA256SUMS does not contain $AssetName"
}

function Test-Checksum([string]$ManifestPath, [string]$ArchivePath, [string]$AssetName) {
  $expected = Find-Checksum $ManifestPath $AssetName
  $actual = (Get-FileHash -Algorithm SHA256 $ArchivePath).Hash.ToLowerInvariant()
  if ($expected -ne $actual) { Fail "checksum mismatch for $AssetName" }
  Write-Host "Checksum verified: $AssetName"
}

# --- Canary tag/manifest parsing -------------------------------------------
# Pure data-in, data-out so tests exercise them without a network call.

# $Releases: the parsed array Invoke-RestMethod returns for the releases API.
# One release per green commit, tagged `v<version>` with the build's sha; the
# suffix is optional only so the frozen pre-2026-09 rolling tag still resolves.
# GitHub lists newest first, so the first match is the newest build.
function Select-CanaryTag($Releases) {
  # An empty list reaches here as $null, which a pipeline still feeds through
  # once, so each tag is read with Get-Prop rather than dot access.
  $match = $Releases | Where-Object { (Get-Prop $_ 'tag_name') -match '^v[0-9].*-canary(\.g?[0-9a-f]{7,40})?$' } | Select-Object -First 1
  return (Get-Prop $match 'tag_name')
}

# One header from a failed request's response. Windows PowerShell 5.1 raises a
# WebException whose Response.Headers is a WebHeaderCollection; PowerShell 7
# raises one whose Response is an HttpResponseMessage with HttpResponseHeaders.
# $null when the header is absent.
function Get-ResponseHeader($Response, [string]$Name) {
  # Read the property directly: both header types are enumerable, and returning
  # one from a function such as Get-Prop unrolls it into its header names.
  if ($null -eq $Response -or $Response.PSObject.Properties.Name -notcontains 'Headers') { return $null }
  $headers = $Response.Headers
  if ($null -eq $headers) { return $null }
  if ($headers -is [System.Net.WebHeaderCollection]) { return $headers[$Name] }
  $values = $null
  if ($headers.TryGetValues($Name, [ref]$values)) { return ($values | Select-Object -First 1) }
  return $null
}

# The error for a failed api.github.com call. GitHub signals a rate limit as
# 429, or as 403 with X-RateLimit-Remaining 0 (primary limit) or Retry-After
# (secondary limit); any other refusal keeps its plain status. Mirrors
# describe_github_api_failure in install.sh.
function Get-GitHubApiFailureMessage($ErrorRecord, [string]$Url, [bool]$Authenticated) {
  $response = Get-Prop $ErrorRecord.Exception 'Response'
  if ($null -eq $response) {
    return "failed to fetch canary releases from ${Url}: $($ErrorRecord.Exception.Message)"
  }

  $status = [int](Get-Prop $response 'StatusCode')
  $remaining = Get-ResponseHeader $response 'X-RateLimit-Remaining'
  $retryAfter = Get-ResponseHeader $response 'Retry-After'
  if ($status -ne 429 -and -not ($status -eq 403 -and ($remaining -eq '0' -or $retryAfter))) {
    return "GitHub API request failed (HTTP $status) for $Url"
  }

  $message = "GitHub API rate limit exceeded (HTTP $status)"
  $reset = Get-ResponseHeader $response 'X-RateLimit-Reset'
  $epoch = 0L
  $resetUtc = $null
  if ([long]::TryParse([string]$reset, [ref]$epoch)) {
    try {
      $resetUtc = [DateTimeOffset]::FromUnixTimeSeconds($epoch).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
    } catch {
      $resetUtc = $null
    }
  }
  if ($resetUtc) {
    $message = "$message; the limit resets at $resetUtc (X-RateLimit-Reset: $reset)"
  } elseif ($retryAfter) {
    $message = "$message; Retry-After: $retryAfter"
  }
  # An anonymous request shares the caller's IP quota; a token raises it. When
  # one was already sent, the suggestion would be wrong, so it is left out.
  if (-not $Authenticated) {
    return "$message. Wait for it to reset and run the installer again, or set GITHUB_TOKEN to raise the limit."
  }
  return "$message. Wait for it to reset, then run the installer again."
}

# The token for api.github.com requests: GITHUB_TOKEN, else GH_TOKEN. An empty
# or blank value counts as unset, because CI systems export an empty
# GITHUB_TOKEN when no secret is wired. $null for an anonymous request.
function Get-GitHubApiToken {
  foreach ($name in 'GITHUB_TOKEN', 'GH_TOKEN') {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ([string]::IsNullOrWhiteSpace($value)) { continue }
    $token = $value.Trim()
    # A header value with a control, space or non-ASCII character makes
    # PowerShell reject the request, and PowerShell 7 quotes the value in that
    # error. Refuse it here instead, without echoing it.
    if ($token -match '[^\x21-\x7E]') {
      Fail "$name contains whitespace, control or non-ASCII characters; refusing to send it"
    }
    return $token
  }
  return $null
}

# Invoke-RestMethod for an api.github.com URL, authenticated when a token is
# set. Only call this for api.github.com: the release asset downloads (Save-Url)
# stay anonymous. The header travels in -Headers, never in a message or the
# command line; PowerShell 7 also drops Authorization on a cross-host redirect
# (unless -PreserveAuthorizationOnRedirect, which is not passed here).
function Invoke-GitHubApi([string]$Url, [string]$Token) {
  $request = @{ Uri = $Url; UseBasicParsing = $true }
  if ($Token) { $request.Headers = @{ Authorization = "Bearer $Token" } }
  $limits = Get-WebTimeouts 'Invoke-RestMethod'
  Invoke-RestMethod @request @limits
}

function Get-CanaryTag {
  $url = "$GitHubApi/releases?per_page=30"
  $token = Get-GitHubApiToken
  try {
    $releases = Invoke-GitHubApi $url $token
  } catch {
    Fail (Get-GitHubApiFailureMessage $_ $url ([bool]$token))
  }
  $tag = Select-CanaryTag $releases
  if (-not $tag) { Fail 'no canary release found' }
  return $tag
}

# A property that may be absent from a JSON object. Set-StrictMode -Version
# Latest throws on direct dot access to a property that is not there, so every
# read of an optional install-origin.json / canary-manifest.json field goes
# through this instead.
function Get-Prop($Object, [string]$Name) {
  if ($null -eq $Object) { return $null }
  if ($Object.PSObject.Properties.Name -contains $Name) { return $Object.$Name }
  return $null
}

function Get-ManifestField([string]$ManifestPath, [string]$Key) {
  $manifest = Get-Content -Raw $ManifestPath | ConvertFrom-Json
  return Get-Prop $manifest $Key
}

# --- install-origin.json -----------------------------------------------
# PowerShell has a real JSON parser, unlike install.sh, so reading and
# rewriting it is a ConvertFrom-Json / ConvertTo-Json round trip that keeps
# every property the object already had. See the format contract in
# apps/api/src/modules/updates/domain/install-origin.ts.

function Read-OriginRecord([string]$Path) {
  if (-not (Test-Path $Path)) { return $null }
  try {
    # The file is UTF-8 without a BOM, which Windows PowerShell 5.1 reads in the
    # ANSI code page unless it is told.
    return Get-Content -Raw -Encoding UTF8 $Path | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Get-VersionChannel([string]$Version) {
  if ($Version -match '-canary') { return 'canary' }
  return 'stable'
}

# Build the record to write: known fields in the documented order (empty ones
# omitted), then whatever property on $Carry this build does not recognise,
# unchanged.
function New-OriginRecord {
  param(
    [string]$Origin,
    [string]$Channel,
    [string]$RecordVersion,
    [string]$PreviousVersion,
    [string]$SourceSha,
    [string]$InstalledAt,
    [string]$Source,
    [string]$BinDir,
    [string[]]$PrunePending,
    $Carry
  )

  $ordered = [ordered]@{
    origin  = $Origin
    channel = $Channel
    version = $RecordVersion
  }
  if (-not [string]::IsNullOrEmpty($PreviousVersion)) { $ordered['previousVersion'] = $PreviousVersion }
  if (-not [string]::IsNullOrEmpty($SourceSha)) { $ordered['sourceSha'] = $SourceSha }
  if (-not [string]::IsNullOrEmpty($InstalledAt)) { $ordered['installedAt'] = $InstalledAt }
  if (-not [string]::IsNullOrEmpty($Source)) { $ordered['source'] = $Source }
  if (-not [string]::IsNullOrEmpty($BinDir)) { $ordered['binDir'] = $BinDir }
  if ($PrunePending -and $PrunePending.Count -gt 0) { $ordered['prunePending'] = @($PrunePending) }

  if ($null -ne $Carry) {
    foreach ($prop in $Carry.PSObject.Properties) {
      if ($OriginKnownKeys -notcontains $prop.Name) {
        $ordered[$prop.Name] = $prop.Value
      }
    }
  }

  return [PSCustomObject]$ordered
}

function Write-OriginRecord([string]$Path, $Record) {
  $json = $Record | ConvertTo-Json -Depth 6
  $tmp = "$Path.tmp.$PID"
  # Explicit no-BOM UTF8: Set-Content -Encoding UTF8 writes a BOM on Windows
  # PowerShell 5.1, and a leading BOM makes JSON.parse throw on the read side.
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($tmp, "$json`r`n", $utf8NoBom)
  Move-Item -Path $tmp -Destination $Path -Force
}

# The version to roll back to from $Current. The record is written after the
# shim moves, so a run that stopped in between left it naming the version that
# was current before: that one is the rollback target, not the previousVersion
# beside it, which is one step older or missing.
function Get-RollbackVersion($Record, [string]$Current) {
  $recorded = Get-Prop $Record 'version'
  if ($recorded -and $recorded -ne $Current) { return $recorded }
  return Get-Prop $Record 'previousVersion'
}

# Record a pointer swap (fresh install, -Use, -Rollback). SourceKind empty
# carries over the previous record's source (a pointer-only republish did not
# download anything new); SourceSha empty drops the field.
function Save-OriginRecord {
  param(
    [string]$InstallRoot,
    [string]$OriginKind,
    [string]$NewVersion,
    [string]$OldVersion,
    [string]$SourceKind,
    [string]$SourceSha,
    [string]$BinDir
  )

  $originFile = Join-Path $InstallRoot 'install-origin.json'
  $existing = Read-OriginRecord $originFile
  $oldSource = Get-Prop $existing 'source'
  $prunePending = Get-Prop $existing 'prunePending'

  # A repair install, a retried upgrade, or -Use <current> reports
  # NewVersion -eq OldVersion: the pointer does not move in this run. Keep the
  # rollback target instead of collapsing previousVersion onto the version
  # that is not changing.
  $previousVersion = if ($NewVersion -eq $OldVersion) { Get-RollbackVersion $existing $NewVersion } else { $OldVersion }

  $sourceVal = if ($SourceKind) { $SourceKind } else { $oldSource }
  $channel = Get-VersionChannel $NewVersion
  $installedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [System.Globalization.CultureInfo]::InvariantCulture)

  $record = New-OriginRecord -Origin $OriginKind -Channel $channel -RecordVersion $NewVersion `
    -PreviousVersion $previousVersion -SourceSha $SourceSha -InstalledAt $installedAt `
    -Source $sourceVal -BinDir $BinDir -PrunePending $prunePending -Carry $existing

  Write-OriginRecord $originFile $record
}

# Record a prune: only prunePending changes, everything else carries over
# unchanged — a prune neither installs nor moves the pointer. The record is
# edited in place, not rebuilt from strings: ConvertFrom-Json in PowerShell 7
# makes a date of installedAt, which ConvertTo-Json writes back as ISO 8601 and
# a [string] parameter does not.
function Save-PruneRecord([string]$InstallRoot, [string[]]$Remaining) {
  $originFile = Join-Path $InstallRoot 'install-origin.json'
  $record = Read-OriginRecord $originFile
  if ($null -eq $record) { return }

  $record.PSObject.Properties.Remove('prunePending')
  if ($Remaining) { $record | Add-Member -NotePropertyName 'prunePending' -NotePropertyValue $Remaining }

  Write-OriginRecord $originFile $record
}

# --- Install layout ----------------------------------------------------

function Get-InstallRoot {
  $override = [Environment]::GetEnvironmentVariable('MANGOSTUDIO_INSTALL_DIR')
  if (-not [string]::IsNullOrWhiteSpace($override)) { return $override }

  $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
  if ([string]::IsNullOrWhiteSpace($localAppData)) {
    Fail 'LocalApplicationData is unavailable; set MANGOSTUDIO_INSTALL_DIR.'
  }

  return Join-Path $localAppData 'mangostudio'
}

function Get-BinDir([string]$InstallRoot) {
  $override = [Environment]::GetEnvironmentVariable('MANGOSTUDIO_BIN_DIR')
  if (-not [string]::IsNullOrWhiteSpace($override)) { return $override }
  return Join-Path $InstallRoot 'bin'
}

function Get-BinCmdPath([string]$BinDir) {
  return Join-Path $BinDir 'mangostudio.cmd'
}

function Split-PathList([AllowNull()][string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return @() }
  return @($Value -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}

function Normalize-PathEntry([string]$Value) {
  try {
    return [System.IO.Path]::GetFullPath($Value).TrimEnd('\')
  } catch {
    return $Value.Trim().TrimEnd('\')
  }
}

function Test-PathListContains([string[]]$Entries, [string]$Candidate) {
  $normalizedCandidate = Normalize-PathEntry $Candidate
  foreach ($entry in $Entries) {
    $normalizedEntry = Normalize-PathEntry $entry
    if ([StringComparer]::OrdinalIgnoreCase.Equals($normalizedEntry, $normalizedCandidate)) {
      return $true
    }
  }
  return $false
}

# The entries of a PATH value. An older installer glued $BinDir onto the only entry of a PATH,
# as in C:\ToolsC:\Users\ada\mangostudio\bin; such an entry comes back as the two it was.
# Wrap a call in @(): PowerShell hands a single entry over as a plain string.
function Get-PathEntries([AllowNull()][string]$Value, [string]$BinDir) {
  foreach ($entry in @(Split-PathList $Value)) {
    $before = $entry.Length - $BinDir.Length
    if ($before -gt 0 -and $BinDir -match '^[A-Za-z]:\\' -and
      $entry.EndsWith($BinDir, [StringComparison]::OrdinalIgnoreCase)) {
      $entry.Substring(0, $before)
      $entry.Substring($before)
    } else {
      $entry
    }
  }
}

# $Value with $BinDir as an entry of its own, once.
function Join-PathWith([AllowNull()][string]$Value, [string]$BinDir) {
  $entries = @(Get-PathEntries $Value $BinDir)
  if (-not (Test-PathListContains $entries $BinDir)) { $entries += $BinDir }
  return $entries -join ';'
}

# $Value without $BinDir.
function Join-PathWithout([AllowNull()][string]$Value, [string]$BinDir) {
  $entries = @(Get-PathEntries $Value $BinDir | Where-Object { -not (Test-PathListContains @($_) $BinDir) })
  return $entries -join ';'
}

function Add-UserPath([string]$BinDir) {
  # Trade-off, left as-is: [Environment]::SetEnvironmentVariable('Path', ...,
  # User) rewrites the registry value as REG_SZ, expanding any %VAR%
  # references the existing REG_EXPAND_SZ value held. Writing the registry
  # value directly (Microsoft.Win32.Registry with
  # RegistryValueKind.ExpandString) would preserve the expandable type, but
  # it would not broadcast WM_SETTINGCHANGE the way SetEnvironmentVariable
  # does, so already-running processes such as Explorer would not observe
  # the PATH update at all.
  $target = [System.EnvironmentVariableTarget]::User
  $userPath = [Environment]::GetEnvironmentVariable('Path', $target)
  $newPath = Join-PathWith $userPath $BinDir
  $env:Path = Join-PathWith $env:Path $BinDir

  if ($newPath -ceq (@(Split-PathList $userPath) -join ';')) { return $false }
  [Environment]::SetEnvironmentVariable('Path', $newPath, $target)
  return $true
}

function Remove-UserPath([string]$BinDir) {
  $target = [System.EnvironmentVariableTarget]::User
  $userPath = [Environment]::GetEnvironmentVariable('Path', $target)
  $newPath = Join-PathWithout $userPath $BinDir

  if ($newPath -ceq (@(Split-PathList $userPath) -join ';')) { return $false }
  [Environment]::SetEnvironmentVariable('Path', $newPath, $target)
  return $true
}

# The version directory a shim points at, absolute and normalized, or $null
# when there is no shim or it is not one of ours. A `%~dp0` target resolves
# against the shim's own directory, exactly the way cmd.exe resolves it.
# Shared by Get-CurrentVersionFromCmd and Invoke-Uninstall so one decode and
# one pattern serve both.
function Get-ShimVersionDir([string]$CmdPath) {
  if (-not (Test-Path $CmdPath)) { return $null }
  $content = Get-Content -Raw -Encoding Oem -ErrorAction SilentlyContinue $CmdPath
  if ([string]::IsNullOrEmpty($content)) { return $null }

  $match = [regex]::Match($content, '"([^"]+)\\mangostudio\.exe"\s+%\*')
  if (-not $match.Success) { return $null }

  $target = $match.Groups[1].Value
  if ($target.StartsWith('%~dp0')) {
    $target = Join-Path (Split-Path $CmdPath -Parent) $target.Substring(5)
  }
  return Normalize-PathEntry $target
}

# Whether a directory sits directly inside this install root — for the version
# directory of a shim on PATH, what makes the shim ours to read a version out
# of, or to remove.
function Test-DirectlyInRoot([string]$InstallRoot, [AllowNull()][string]$Dir) {
  if ([string]::IsNullOrEmpty($Dir)) { return $false }
  $parent = Normalize-PathEntry (Split-Path $Dir -Parent)
  return [StringComparer]::OrdinalIgnoreCase.Equals($parent, (Normalize-PathEntry $InstallRoot))
}

# Whether a directory is a version this installer (or the Cargo launcher) put
# there. The name alone proves nothing in a shared root such as C:\Tools, where
# another program can keep a 1.2.3 of its own: the hub has to be in it. A
# junction is never ours, and Windows PowerShell 5.1 would follow it.
function Test-InstalledVersion([string]$Dir) {
  if ((Split-Path $Dir -Leaf) -notmatch '^\d+\.\d+\.\d+') { return $false }
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'mangostudio.exe') -PathType Leaf)) { return $false }
  return -not (Test-ReparsePoint (Get-Item -LiteralPath $Dir -Force))
}

# Whether the record names this directory as one an earlier prune could not
# remove. That prune may have deleted the hub before it stopped at another
# file, which leaves nothing in the directory for Test-InstalledVersion to know
# it by.
function Test-PrunePending([string]$Dir) {
  $name = Split-Path $Dir -Leaf
  if ($name -notmatch '^\d+\.\d+\.\d+') { return $false }
  $record = Read-OriginRecord (Join-Path (Split-Path $Dir -Parent) 'install-origin.json')
  if (@(Get-Prop $record 'prunePending') -notcontains $name) { return $false }
  return -not (Test-ReparsePoint (Get-Item -LiteralPath $Dir -Force))
}

# Repeats $Action for up to three seconds while it fails, then throws its error. A
# virus scan or a program that is just exiting holds a file only briefly.
function Invoke-WhileHeld([scriptblock]$Action) {
  $waited = [System.Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    try {
      & $Action
      return
    } catch {
      if ($waited.Elapsed.TotalSeconds -ge 3) { throw }
    }
    Start-Sleep -Milliseconds 200
  }
}

# Whether a program runs from this version directory. Windows refuses to open a
# running executable for writing, however it was started; Get-Process would name
# the `current` junction for a hub started through it. A hub whose version was
# installed again runs from the copy Install-VersionTree set aside, and still
# starts its runtime from $Dir. An executable that cannot be opened for another
# reason counts as running: keeping a version is the side to err on.
function Test-VersionRunning([string]$Dir) {
  $replaced = Join-Path (Split-Path $Dir -Parent) ".rollback-$(Split-Path $Dir -Leaf)-*"
  $copies = @($Dir) + @(Get-ChildItem -Path $replaced -Directory -Force | ForEach-Object { $_.FullName })
  $executables = foreach ($copy in $copies) {
    foreach ($name in @('mangostudio.exe', 'mangostudio-runtime.exe')) { Join-Path $copy $name }
  }
  foreach ($exePath in $executables) {
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { continue }
    try {
      Invoke-WhileHeld {
        [System.IO.File]::Open($exePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None).Dispose()
      }
    } catch {
      return $true
    }
  }
  return $false
}

# Whether $Version is what the install points at now or rolls back to.
function Test-CurrentOrPrevious([string]$InstallRoot, [string]$BinDir, [string]$Version) {
  $current = Resolve-CurrentVersion $InstallRoot (Get-BinCmdPath $BinDir)
  if ($Version -eq $current) { return $true }
  $record = Read-OriginRecord (Join-Path $InstallRoot 'install-origin.json')
  return $Version -eq (Get-RollbackVersion $record $current)
}

# Whether the process that made a scratch directory still runs. Its id is the
# last part of the name: .install-<version>-<pid>, .staging-<version>-<pid>. A
# copy Install-VersionTree set aside ends in a guid and has no owner to wait for.
function Test-ScratchInUse([string]$Name) {
  if ($Name -notmatch '[-.]([1-9]\d{0,8})$') { return $false }
  return $null -ne (Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue)
}

function Test-ReparsePoint($Item) {
  return ($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
}

# The .cmd shim's own quoted path is the single source of truth for "what
# version is current" — it is identical in shape whether this build wrote it
# or a pre-`current` install did, so it doubles as legacy detection.
function Get-CurrentVersionFromCmd([string]$InstallRoot, [string]$CmdPath) {
  $versionDir = Get-ShimVersionDir $CmdPath
  if (-not (Test-DirectlyInRoot $InstallRoot $versionDir)) { return $null }
  return Split-Path $versionDir -Leaf
}

function Resolve-CurrentVersion([string]$InstallRoot, [string]$CmdPath) {
  $fromCmd = Get-CurrentVersionFromCmd $InstallRoot $CmdPath
  if ($fromCmd) { return $fromCmd }

  $originFile = Join-Path $InstallRoot 'install-origin.json'
  $existing = Read-OriginRecord $originFile
  $fromOrigin = Get-Prop $existing 'version'
  if ($fromOrigin) { return $fromOrigin }

  return $null
}

# Never Remove-Item -Recurse a junction: PowerShell 5.1 follows the reparse
# point and deletes the *target's* contents instead of just the link.
# Best-effort by contract — the caller decides what a leftover means. The
# native rmdir fallback needs its own catch because a native command writing
# to stderr is a terminating error under $ErrorActionPreference = 'Stop'.
function Remove-Junction([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  try {
    [System.IO.Directory]::Delete($Path)
  } catch {
    try { cmd /c rmdir "$Path" 2>&1 | Out-Null } catch { }
  }
}

# The hub resolves a detached restart and a service unit through this junction
# (pointerPathForRoot in hub-executable.ts), so it is load-bearing, not a
# browsing shortcut: without it resolveHubExecutable falls back to the
# versioned path of the process doing the restarting — the build this install
# just replaced — and the restart silently brings the old exe back.
#
# So: create the replacement beside the old one and rename it over, and fail
# the install if any of that does not work. A creation failure then leaves the
# previous pointer intact rather than no pointer at all. Verified on Windows
# PowerShell 5.1: Rename-Item moves the reparse point itself, leaving both
# version directories untouched.
function Set-CurrentJunction([string]$InstallRoot, [string]$Version) {
  $junctionPath = Join-Path $InstallRoot 'current'
  $stagePath = Join-Path $InstallRoot ".current.$PID"

  try {
    Remove-Junction $stagePath
    New-Item -ItemType Junction -Path $stagePath -Target (Join-Path $InstallRoot $Version) -ErrorAction Stop | Out-Null
    Remove-Junction $junctionPath
    Rename-Item -LiteralPath $stagePath -NewName 'current' -ErrorAction Stop
  } catch {
    Remove-Junction $stagePath
    Fail "cannot point $junctionPath at ${Version}: $($_.Exception.Message)"
  }
}

# The Cargo launcher (crates/mangostudio-launcher) serializes every install of
# one version on an exclusive lock on "<install root>\.launcher-<version>.lock"
# (LockFileEx on Windows, flock(2) elsewhere, where install.sh takes it).
# Replacing "<install root>\<version>" here without that lock lets a launcher's
# move land between the Remove-Item and the Move-Item, or lets the Remove-Item
# delete the tree the launcher just moved in. So the swap, and a prune's
# removal of a version, hold the same lock on the same file. FileStream.Lock
# is a byte-range lock from offset 0 over the largest range, which overlaps the
# launcher's whole-file lock. A process that dies drops it with its handle.
#
# Seconds to wait for another installer of the same version before giving up.
# The launcher's own ceiling is an hour; the variable exists for tests, which
# give it a fraction of a second.
# Up to 9 digits with an optional fraction of up to 3, the same rule as
# install.sh: anything else ("10s", "-1", " 5", ".5", "1.5.2") warns and falls
# back to the default. Returns seconds as a [double].
function Get-InstallLockTimeoutSeconds {
  $raw = [string][Environment]::GetEnvironmentVariable('MANGOSTUDIO_INSTALL_LOCK_TIMEOUT')
  if ($raw -eq '') { return [double]3600 }
  if ($raw -cmatch '\A[0-9]{1,9}(\.[0-9]{1,3})?\z') {
    return [double]::Parse($raw, [System.Globalization.CultureInfo]::InvariantCulture)
  }
  Write-Warning "MANGOSTUDIO_INSTALL_LOCK_TIMEOUT=$raw is not a number of seconds (digits with an optional .fraction of up to 3 digits, such as 30 or 0.5); using 3600"
  return [double]3600
}

# ERROR_LOCK_VIOLATION (33): another handle holds a conflicting byte-range lock.
# Any other failure means this host cannot lock this file at all. A .NET
# method called from PowerShell reports its exception wrapped in a
# MethodInvocationException, so the IOException is the inner one.
function Test-LockViolation($Failure) {
  if ($Failure -is [System.Management.Automation.MethodInvocationException] -and $null -ne $Failure.InnerException) {
    $Failure = $Failure.InnerException
  }
  return (($Failure -is [System.IO.IOException]) -and (($Failure.HResult -band 0xFFFF) -eq 33))
}

# Take the lock of $Version, waiting for another holder, and return the open
# stream that holds it ($null when this host cannot lock: warned about and let
# through, which is how installs ran before this lock existed). Throws only when
# the holder outlasts MANGOSTUDIO_INSTALL_LOCK_TIMEOUT. Release it with
# Exit-VersionLock. $TimeoutSeconds replaces that variable's value when given.
function Enter-VersionLock([string]$InstallRoot, [string]$Version, [Nullable[double]]$TimeoutSeconds) {
  $lockPath = Join-Path $InstallRoot ".launcher-$Version.lock"
  New-Item -ItemType Directory -Force $InstallRoot | Out-Null

  $stream = $null
  try {
    $stream = New-Object System.IO.FileStream($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite)
  } catch {
    Write-Warning "cannot open $lockPath ($($_.Exception.Message)); continuing without the install lock"
    return $null
  }

  $timeout = if ($null -ne $TimeoutSeconds) { $TimeoutSeconds } else { Get-InstallLockTimeoutSeconds }
  $waited = [System.Diagnostics.Stopwatch]::StartNew()
  $nextNotice = 0
  while ($true) {
    try {
      $stream.Lock(0, [long]::MaxValue)
      return $stream
    } catch {
      if (-not (Test-LockViolation $_.Exception)) {
        $stream.Dispose()
        Write-Warning "cannot lock $lockPath ($($_.Exception.Message)); continuing without the install lock"
        return $null
      }
    }

    if ($waited.Elapsed.TotalSeconds -ge $timeout) {
      $stream.Dispose()
      Fail "another installer is still using $Version after $([math]::Round($waited.Elapsed.TotalSeconds, 1))s (lock $lockPath); not waiting longer. Run the command again once it finishes."
    }
    if ($waited.Elapsed.TotalSeconds -ge $nextNotice) {
      Write-Host "Waiting for another installer to finish with $Version ($([int]$waited.Elapsed.TotalSeconds)s so far)..."
      $nextNotice = $waited.Elapsed.TotalSeconds + 30
    }
    Start-Sleep -Milliseconds 200
  }
}

# Drop the lock Enter-VersionLock returned. Takes $null: no lock was held.
function Exit-VersionLock($Lock) {
  if ($null -ne $Lock) { $Lock.Dispose() }
}

# $TargetPath relative to $BaseDir, or $null when there is no relative form
# (different drive, a UNC share, anything that does not round-trip).
function Get-RelativePathOrNull([string]$BaseDir, [string]$TargetPath) {
  try {
    $base = New-Object System.Uri((Normalize-PathEntry $BaseDir) + '\')
    $target = New-Object System.Uri((Normalize-PathEntry $TargetPath))
    $relative = [System.Uri]::UnescapeDataString($base.MakeRelativeUri($target).ToString())
    $relative = $relative.Replace('/', '\')
    # A relative path never carries a drive letter or a scheme; MakeRelativeUri
    # hands back the absolute uri when it cannot relativize.
    if ([string]::IsNullOrEmpty($relative) -or $relative.Contains(':')) { return $null }
    if ($relative.StartsWith('\')) { return $null }
    $roundTrip = Normalize-PathEntry (Join-Path $BaseDir $relative)
    if (-not [StringComparer]::OrdinalIgnoreCase.Equals($roundTrip, (Normalize-PathEntry $TargetPath))) {
      return $null
    }
    return $relative
  } catch {
    return $null
  }
}

# What the shim's quoted target should say. cmd.exe decodes a .cmd in the
# console's OEM code page, so an install path holding a character outside that
# page cannot be written into the shim body at all — host-verified on Windows
# 11 24H2 at CP850, an Oem, ASCII, UTF-8 (with or without a BOM) and UTF-16
# shim all fail to find C:\Users\<CJK>\...\mangostudio.exe. cmd resolves
# %~dp0 itself, in Unicode, so a target written relative to the shim keeps
# every non-ASCII segment out of the file: this installer puts the shim in
# <root>\bin, one level from a version directory whose name is a semver, so
# the relative form is `%~dp0..\<version>\mangostudio.exe` — pure ASCII
# whatever the install root is called. A MANGOSTUDIO_BIN_DIR somewhere with
# its own non-ASCII segments keeps the absolute path, no worse than before.
function Get-ShimTarget([string]$BinDir, [string]$ExePath) {
  $relative = Get-RelativePathOrNull $BinDir $ExePath
  if ([string]::IsNullOrEmpty($relative)) { return $ExePath }
  if ($relative -match '[^\u0020-\u007E]') { return $ExePath }
  return '%~dp0' + $relative
}

# cmd.exe reads a .cmd line by line, reopening it after each command and going
# on at the old byte offset, and an upgrade replaces this shim while the hub it
# started still runs. So the line that starts the hub ends the batch itself
# (`call exit /b %errorlevel%`; a plain `exit /b` there reports 0 to `cmd /c`),
# and a cmd.exe still running the earlier one-line shim resumes inside the
# padding and leaves through `@exit /b` with the hub's exit code. That offset is
# the old shim's length, under 320 bytes for any path cmd.exe can run.
function Write-Shim([string]$InstallRoot, [string]$Version, [string]$BinDir) {
  $exePath = Join-Path (Join-Path $InstallRoot $Version) 'mangostudio.exe'
  $shimPath = Get-BinCmdPath $BinDir
  $tmp = "$shimPath.tmp.$PID"
  New-Item -ItemType Directory -Force $BinDir | Out-Null
  # OEM, not ASCII: for the absolute fallback below, ASCII would replace every
  # non-ASCII character in the install path with `?`, and a profile such as
  # C:\Users\José\... survives OEM. Get-ShimVersionDir decodes the same way.
  Set-Content -Path $tmp -Encoding Oem -Value @(
    '@echo off',
    '@goto run',
    ((' ' * 320) + '@exit /b %errorlevel%'),
    ':run',
    ('"{0}" %* & call exit /b %%errorlevel%%' -f (Get-ShimTarget $BinDir $exePath))
  )
  Move-Item -Path $tmp -Destination $shimPath -Force
  return $shimPath
}

function Write-NextSteps {
  Write-Host 'Run: mangostudio serve'
  Write-Host 'Then open: http://localhost:3001'
}

# The system tar (bsdtar, shipped with Windows 10 1803+) by full path, never
# whichever tar.exe PATH finds first: a GNU tar ahead of it (Git's usr\bin, as
# on a GitHub-hosted runner) reads the "C:" of an archive path as a remote host.
# SystemRoot says where Windows lives, windir is the same directory under its
# older name. With neither set there is nothing to build the path from, and
# falling back to the bare name would bring the PATH lookup back, so it fails.
# Both values are parameters, defaulting to the environment, so a test can pass
# them without unsetting variables the PowerShell host itself relies on.
function Get-SystemTarPath([string]$SystemRoot = $env:SystemRoot, [string]$Windir = $env:windir) {
  $windowsDir = $SystemRoot
  if (-not $windowsDir) { $windowsDir = $Windir }
  if (-not $windowsDir) {
    Fail 'cannot locate the Windows system tar.exe | expected: SystemRoot or windir set | received: neither is set'
  }
  $systemTar = Join-Path $windowsDir 'System32\tar.exe'
  if (-not (Test-Path -LiteralPath $systemTar)) {
    Fail "the Windows system tar.exe is missing | expected: $systemTar | received: no such file"
  }
  return $systemTar
}

# Extract into a scratch directory and return its path. Never touches
# "<install_root>/<version>" — that swap only happens once the caller has
# smoke-checked these bytes, so a corrupt re-install of an already-installed
# version can never destroy the good directory it is trying to replace.
function Expand-NpmTarball([string]$ArchivePath, [string]$DestinationPath) {
  $stagingDir = "$DestinationPath.npm-staging"
  if (Test-Path $stagingDir) { Remove-Item $stagingDir -Recurse -Force }
  New-Item -ItemType Directory -Force $stagingDir | Out-Null

  try {
    $tar = Get-SystemTarPath
    & $tar -xzf $ArchivePath -C $stagingDir
    if ($LASTEXITCODE -ne 0) {
      Fail "$tar failed to extract $ArchivePath | expected: exit code: 0 | received: exit code: $LASTEXITCODE"
    }

    $packageDir = Join-Path $stagingDir 'package'
    if (-not (Test-Path $packageDir)) { Fail "npm archive is missing a package/ directory: $ArchivePath" }
    Get-ChildItem -Path $packageDir -Force | Move-Item -Destination $DestinationPath -Force
  } catch {
    Remove-Item $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    throw
  }
  Remove-Item $stagingDir -Recurse -Force
}

function Expand-InstallArchive([string]$ArchivePath, [string]$Version, [string]$InstallRoot) {
  $tempInstall = Join-Path $InstallRoot ".install-$Version-$PID"
  if (Test-Path $tempInstall) { Remove-Item $tempInstall -Recurse -Force }
  New-Item -ItemType Directory -Force $tempInstall | Out-Null

  try {
    if ($ArchivePath -like '*.tgz') {
      Expand-NpmTarball $ArchivePath $tempInstall
    } elseif ($ArchivePath -like '*.zip') {
      # Expand-Archive is a module function, which does not see the caller's
      # $ErrorActionPreference.
      Expand-Archive -Path $ArchivePath -DestinationPath $tempInstall -Force -ErrorAction Stop
    } else {
      Fail "unsupported archive type: $ArchivePath"
    }

    if (-not (Test-Path (Join-Path $tempInstall 'mangostudio.exe'))) {
      Fail 'archive is missing mangostudio.exe'
    }
  } catch {
    Remove-Item $tempInstall -Recurse -Force -ErrorAction SilentlyContinue
    throw
  }
  return $tempInstall
}

# The status the Windows loader gives a process it could not start. It has no
# stderr to write to, so the exit code is the only trace of a missing DLL; the
# named ones are the three a broken install actually produces.
function Format-ProbeExitCode([int]$Code) {
  $hex = '{0:X8}' -f $Code
  $name = switch ($hex) {
    'C0000135' { 'STATUS_DLL_NOT_FOUND' }
    'C000007B' { 'STATUS_INVALID_IMAGE_FORMAT' }
    'C0000139' { 'STATUS_ENTRYPOINT_NOT_FOUND' }
    default { '' }
  }
  if ($name) { return "$Code (0x$hex, $name)" }
  return "$Code (0x$hex)"
}

# What "<exe> --version" printed and how it ended. Under $ErrorActionPreference
# = 'Stop', Windows PowerShell 5.1 turns the first stderr line of a native
# command into a terminating error (even with 2>$null) and then reports an
# exit code of its own choosing, so the preference is relaxed for the call
# alone. stderr is read through 2>&1 as ErrorRecords (a file redirect would
# prefix PowerShell's own NativeCommandError text). Only the first lines of
# either stream are kept and the rest is drained, so a chatty binary cannot
# grow this process. An image Windows cannot load (truncated, not a PE) never
# runs and has no exit code: the engine's exception is the only diagnostic.
function Invoke-VersionProbe([string]$ExePath, [int]$LineLimit) {
  $stdout = New-Object System.Collections.Generic.List[string]
  $stderr = New-Object System.Collections.Generic.List[string]
  $startError = $null
  $global:LASTEXITCODE = $null
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $ExePath '--version' 2>&1 | ForEach-Object {
      $line = if ($null -eq $_) { '' } else { $_.ToString() }
      if ($_ -is [System.Management.Automation.ErrorRecord]) {
        if ($stderr.Count -lt $LineLimit) { $stderr.Add($line) }
      } elseif ($stdout.Count -lt $LineLimit) {
        $stdout.Add($line)
      }
    }
  } catch {
    $startError = $_.Exception.Message
  } finally {
    $ErrorActionPreference = $previousPreference
  }
  $exitCode = $global:LASTEXITCODE
  return [pscustomobject]@{
    Stdout = $stdout.ToArray()
    Stderr = $stderr.ToArray()
    ExitCode = $exitCode
    StartError = $startError
  }
}

# The engine appends the script position ("At <file>:<n> char:<n>" and the
# source line) to a start failure; only the first sentence is the reason.
function Format-StartError([string]$Message) {
  $text = ($Message -split '\r?\n')[0]
  $text = $text -replace '(?<=\.)At \S.*? char:\d+.*$', ''
  return $text.Trim()
}

# Run "<dir>\mangostudio.exe --version" and compare to what we meant to
# install, before the pointer moves. RemoveOnFailure=$true for a directory
# this run just created (fresh install/local/canary); $false for -Use/
# -Rollback, which reuse a directory that predates this run. A failed check
# has the probe's exit code, stderr and start error appended to the message,
# as install.sh does, so the reason the hub did not run reaches the user. A
# non-zero exit fails the check even when the probe printed the right version.
function Test-SmokeOrFail([string]$Dir, [string]$Expected, [bool]$RemoveOnFailure) {
  $exePath = Join-Path $Dir 'mangostudio.exe'
  $probe = Invoke-VersionProbe $exePath 10
  $actual = $null
  if ($probe.Stdout.Count -gt 0) { $actual = $probe.Stdout[0].Trim() }
  # A probe that printed the right version and then exited non-zero did not
  # run cleanly, so what it printed does not count, as in install.sh's
  # smoke_or_fail. A start failure has no exit code and no output either.
  if ($null -ne $probe.ExitCode -and $probe.ExitCode -ne 0) { $actual = $null }

  if ($actual -eq $Expected) { return }

  # Windows can still hold the exe handle open right after the smoke-check
  # process exits; a few short retries usually clear it. Cleanup is
  # best-effort either way — the diagnostic below must reach the caller, not
  # an access-denied error from Remove-Item.
  if ($RemoveOnFailure -and (Test-Path $Dir)) {
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
      Remove-Item -Recurse -Force $Dir -ErrorAction SilentlyContinue
      if (-not (Test-Path $Dir)) { break }
      Start-Sleep -Milliseconds 200
    }
  }
  $received = if ($actual) { $actual } else { '<none>' }
  $message = "expected version: $Expected | received: $received"
  if ($probe.StartError) {
    $message += "`n  probe: $exePath --version | expected: it starts | received: $(Format-StartError $probe.StartError)"
  } elseif ($null -ne $probe.ExitCode -and $probe.ExitCode -ne 0) {
    $message += "`n  probe: $exePath --version | expected: exit code: 0 | received: exit code: $(Format-ProbeExitCode $probe.ExitCode)"
  }
  if ($probe.Stderr.Count -gt 0) {
    # Continuation lines line up under the first so the block reads as one.
    $message += "`n  stderr: " + ($probe.Stderr -join "`n          ")
  }
  Fail $message
}

# --- Actions -------------------------------------------------------------

# Move the checked scratch copy to "<install root>\<version>", as the Cargo
# launcher's replace_install does: the tree in the way is renamed aside and
# deleted only once the new one is in. Deleting it first took
# mangostudio-runtime.exe from a running hub and then stopped at the locked
# mangostudio.exe. NTFS renames a directory with a running exe in it (checked
# on Windows 11), but refuses while a process has it as its working directory
# or holds another file in it open; that fails here with nothing changed.
#
# The smoke check ran on the scratch copy, so the version lock is held only from
# this swap until the caller has recorded the version: the prune of another
# upgrade would remove one that nothing points at yet. Returns the lock for the
# caller to release. The finally block also covers Ctrl-C, which skips a catch: during
# the lock wait (up to an hour) or between the two renames.
function Install-VersionTree([string]$InstallRoot, [string]$Version, [string]$TempInstall) {
  $installDir = Join-Path $InstallRoot $Version
  # A .rollback- name, so that -Prune sweeps a copy that could not be deleted.
  # Not $PID: with irm | iex that is the user's shell, the same for every install in the window,
  # and a copy that is still locked keeps its name.
  $replacedName = ".rollback-$Version-$([guid]::NewGuid().ToString('N'))"
  $replacedDir = Join-Path $InstallRoot $replacedName
  $versionLock = $null
  $installed = $false
  try {
    $versionLock = Enter-VersionLock $InstallRoot $Version
    try {
      if (Test-Path -LiteralPath $installDir) {
        Invoke-WhileHeld { Rename-Item -LiteralPath $installDir -NewName $replacedName -ErrorAction Stop }
      }
      Invoke-WhileHeld { Rename-Item -LiteralPath $TempInstall -NewName $Version -ErrorAction Stop }
    } catch {
      Fail "cannot replace ${installDir}: $($_.Exception.Message) Stop MangoStudio, close whatever uses that directory and run the installer again."
    }
    $installed = $true
  } finally {
    if (-not $installed) {
      if ((Test-Path -LiteralPath $replacedDir) -and -not (Test-Path -LiteralPath $installDir)) {
        # Caught, so that a failure here still reaches the cleanup below.
        try {
          Invoke-WhileHeld { Rename-Item -LiteralPath $replacedDir -NewName $Version -ErrorAction Stop }
        } catch {
          Write-Warning "cannot put the old version back: $($_.Exception.Message) Rename $replacedDir to $Version."
        }
      }
      Remove-Item -LiteralPath $TempInstall -Recurse -Force -ErrorAction SilentlyContinue
      Exit-VersionLock $versionLock
    }
  }

  if (Test-Path -LiteralPath $replacedDir) {
    Remove-Item -LiteralPath $replacedDir -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $replacedDir) {
      Write-Host "The replaced copy is still in use and stays in $replacedDir; -Prune removes it after MangoStudio restarts."
    }
  }
  return $versionLock
}

function Complete-Install([string]$InstallRoot, [string]$BinDir, [string]$OriginKind, [string]$ArchivePath, [string]$InstallVersion, [string]$SourceKind, [string]$SourceSha) {
  $installDir = Join-Path $InstallRoot $InstallVersion
  $tempInstall = Expand-InstallArchive $ArchivePath $InstallVersion $InstallRoot
  Test-SmokeOrFail $tempInstall $InstallVersion $true
  $versionLock = Install-VersionTree $InstallRoot $InstallVersion $tempInstall
  try {
    $oldVersion = Resolve-CurrentVersion $InstallRoot (Get-BinCmdPath $BinDir)

    # Junction first: it is the pointer a restart resolves through, so a failure
    # there has to stop the install while the shim and the origin record still
    # name the previous version.
    Set-CurrentJunction $InstallRoot $InstallVersion
    $shimPath = Write-Shim $InstallRoot $InstallVersion $BinDir
    Save-OriginRecord -InstallRoot $InstallRoot -OriginKind $OriginKind -NewVersion $InstallVersion `
      -OldVersion $oldVersion -SourceKind $SourceKind -SourceSha $SourceSha -BinDir $BinDir
  } finally {
    Exit-VersionLock $versionLock
  }

  $pathChanged = Add-UserPath $BinDir

  Write-Host "Installed MangoStudio $InstallVersion to $installDir"
  Write-Host "Created $shimPath"
  if ($OriginKind -eq 'upgrade') { Invoke-PruneAfterUpgrade $InstallRoot $BinDir }
  if ($pathChanged) {
    Write-Host "Added $BinDir to your user PATH. Restart open shells before running mangostudio there."
  } else {
    Write-Host "$BinDir is already on your user PATH."
  }
  Write-NextSteps
}

function Install-FromRelease([string]$InstallRoot, [string]$BinDir, [string]$OriginKind, [string]$Platform, [string]$TempDir) {
  $envVersion = [Environment]::GetEnvironmentVariable('MANGOSTUDIO_VERSION')
  $installVersion = if ($Version) {
    Normalize-Version $Version
  } elseif (-not [string]::IsNullOrWhiteSpace($envVersion)) {
    Normalize-Version $envVersion
  } else {
    Resolve-LatestVersion
  }

  $assetName = "mangostudio-$installVersion-$Platform.zip"
  $archivePath = Join-Path $TempDir $assetName
  $checksumPath = Join-Path $TempDir 'SHA256SUMS'
  Write-Host "Downloading MangoStudio $installVersion for $Platform"
  Save-Url "$GitHubBase/releases/download/v$installVersion/$assetName" $archivePath
  Save-Url "$GitHubBase/releases/download/v$installVersion/SHA256SUMS" $checksumPath
  Test-Checksum $checksumPath $archivePath $assetName

  Complete-Install $InstallRoot $BinDir $OriginKind $archivePath $installVersion 'github-release' ''
}

function Install-FromLocalArchive([string]$InstallRoot, [string]$BinDir, [string]$OriginKind, [string]$Platform) {
  $archive = $Local
  $envVersion = [Environment]::GetEnvironmentVariable('MANGOSTUDIO_VERSION')

  if ($archive -like '*.tgz') {
    if ([string]::IsNullOrWhiteSpace($Version) -and [string]::IsNullOrWhiteSpace($envVersion)) {
      Fail 'npm archives do not carry a version in their name; pass -Version or set MANGOSTUDIO_VERSION'
    }
    # PowerShell only accepts if/else as an expression in a direct assignment,
    # not nested inside a parenthesized argument — so the raw value is
    # resolved on its own line before normalizing it.
    $rawVersion = if ($Version) { $Version } else { $envVersion }
    $installVersion = Normalize-Version $rawVersion
    $sourceKind = 'npm-registry'
  } else {
    $installVersion = if ($Version) {
      Normalize-Version $Version
    } elseif (-not [string]::IsNullOrWhiteSpace($envVersion)) {
      Normalize-Version $envVersion
    } else {
      Get-VersionFromLocalArchive $archive $Platform
    }
    $sourceKind = 'local-archive'
  }

  Write-Host "Installing MangoStudio $installVersion from $archive"
  Complete-Install $InstallRoot $BinDir $OriginKind $archive $installVersion $sourceKind ''
}

function Install-FromCanary([string]$InstallRoot, [string]$BinDir, [string]$OriginKind, [string]$Platform, [string]$TempDir) {
  $tag = Get-CanaryTag
  $tagVersion = Normalize-Version $tag
  $assetName = "mangostudio-$tagVersion-$Platform.zip"
  $sumsPath = Join-Path $TempDir 'SHA256SUMS'
  $manifestPath = Join-Path $TempDir 'canary-manifest.json'
  $archivePath = Join-Path $TempDir $assetName

  Write-Host "Resolving canary release $tag"
  Save-Url "$GitHubBase/releases/download/$tag/SHA256SUMS" $sumsPath

  $installVersion = $tagVersion
  $sourceSha = ''
  $manifestDownloaded = $false
  try {
    Save-Url "$GitHubBase/releases/download/$tag/canary-manifest.json" $manifestPath
    $manifestDownloaded = $true
  } catch {
    $manifestDownloaded = $false
  }

  if ($manifestDownloaded) {
    # A manifest that failed to download is tolerated (fall back to the tag
    # version); a manifest that fails its checksum is not — that is a real
    # error and must not be swallowed the same way.
    Test-Checksum $sumsPath $manifestPath 'canary-manifest.json'
    $manifestVersion = Get-ManifestField $manifestPath 'version'
    if ($manifestVersion) { $installVersion = $manifestVersion }
    $sourceSha = Get-ManifestField $manifestPath 'sourceSha'
    if (-not $sourceSha) { $sourceSha = '' }
  }

  Write-Host "Downloading MangoStudio $installVersion (canary, $tag) for $Platform"
  Save-Url "$GitHubBase/releases/download/$tag/$assetName" $archivePath
  Test-Checksum $sumsPath $archivePath $assetName

  Complete-Install $InstallRoot $BinDir $OriginKind $archivePath $installVersion 'github-release' $sourceSha
}

function Invoke-Use([string]$InstallRoot, [string]$BinDir, [string]$OriginKind, [string]$Requested) {
  $requested = Normalize-Version $Requested
  $versionDir = Join-Path $InstallRoot $requested
  $missing = "version $requested is not installed at $versionDir"
  # Asked twice: here so that a mistyped version creates no root and no lock
  # file, and again under the lock, because a prune may have removed it since.
  if (-not (Test-Path $versionDir)) { Fail $missing }

  # Held until the record names the version: a prune would otherwise remove it
  # before anything points at it, and leave `current` dangling.
  $versionLock = Enter-VersionLock $InstallRoot $requested
  try {
    if (-not (Test-Path $versionDir)) { Fail $missing }

    Test-SmokeOrFail $versionDir $requested $false

    $oldVersion = Resolve-CurrentVersion $InstallRoot (Get-BinCmdPath $BinDir)

    Set-CurrentJunction $InstallRoot $requested
    Write-Shim $InstallRoot $requested $BinDir | Out-Null
    Save-OriginRecord -InstallRoot $InstallRoot -OriginKind $OriginKind -NewVersion $requested `
      -OldVersion $oldVersion -SourceKind '' -SourceSha '' -BinDir $BinDir
  } finally {
    Exit-VersionLock $versionLock
  }
  Add-UserPath $BinDir | Out-Null

  Write-Host "Now using MangoStudio $requested"
  Write-NextSteps
}

function Invoke-Rollback([string]$InstallRoot, [string]$BinDir, [string]$OriginKind) {
  $originFile = Join-Path $InstallRoot 'install-origin.json'
  if (-not (Test-Path $originFile)) { Fail 'no install-origin.json found; nothing to roll back to' }
  $current = Resolve-CurrentVersion $InstallRoot (Get-BinCmdPath $BinDir)
  $previous = Get-RollbackVersion (Read-OriginRecord $originFile) $current
  if ([string]::IsNullOrWhiteSpace($previous)) { Fail 'no previous version recorded to roll back to' }
  Invoke-Use $InstallRoot $BinDir $OriginKind $previous
}

# The last step of an upgrade the hub runs. The new version is in place by now, so
# nothing that goes wrong here may fail the upgrade, and no other installer's lock
# is worth more than a few seconds of it: what stays is removed next time.
function Invoke-PruneAfterUpgrade([string]$InstallRoot, [string]$BinDir) {
  try {
    Invoke-Prune $InstallRoot $BinDir 5
  } catch {
    Write-Host "Old versions were not all removed; the next upgrade tries again. $($_.Exception.Message)"
  }
}

function Invoke-Prune([string]$InstallRoot, [string]$BinDir, [Nullable[double]]$LockTimeoutSeconds) {
  $current = Resolve-CurrentVersion $InstallRoot (Get-BinCmdPath $BinDir)
  if ([string]::IsNullOrWhiteSpace($current)) { Fail 'no current version recorded; nothing to prune against' }

  # ForEach-Object runs its script block in a child scope, so a name this loop
  # could not remove is emitted to the pipeline rather than accumulated into an
  # outer variable via +=  — the latter would silently write to a local shadow
  # and never reach $remaining below.
  $remaining = @(Get-ChildItem -Path $InstallRoot -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object {
      $name = $_.Name
      if (-not ((Test-InstalledVersion $_.FullName) -or (Test-PrunePending $_.FullName))) { return }
      if (Test-CurrentOrPrevious $InstallRoot $BinDir $name) { return }

      # Remove-Item would delete the runtime next to a running hub, which starts
      # it on demand, before it stopped at the locked mangostudio.exe.
      if (Test-VersionRunning $_.FullName) {
        Write-Host "Kept $name, which is in use"
        return $name
      }

      # A launcher installing this version holds its lock while it moves a
      # tree in; a prune that outwaits it leaves the version for the next run.
      $versionLock = $null
      try {
        $versionLock = Enter-VersionLock $InstallRoot $name $LockTimeoutSeconds
      } catch {
        Write-Host "Could not remove $name (another installer holds its lock; run again once it finishes)"
        return $name
      }
      try {
        # The installer that held the lock may have made this version the current one.
        if (Test-CurrentOrPrevious $InstallRoot $BinDir $name) { return }
        Remove-Item -Path $_.FullName -Recurse -Force -ErrorAction Stop
        Write-Host "Removed $name"
      } catch {
        Write-Host "Could not remove $name (close editors or stop the process, then run again)"
        return $name
      } finally {
        Exit-VersionLock $versionLock
      }
    })

  # Leftover scratch directories from an install/upgrade that failed before
  # the swap (Expand-InstallArchive) or was interrupted mid-flight. They
  # never match the version-directory pattern above, so a plain prune leaves
  # them to accumulate forever; sweep them explicitly. The one of a live process
  # is not left over: an upgrade runs this script from its own.
  Get-ChildItem -Path $InstallRoot -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\.(install|staging|rollback)-\d+\.\d+\.\d+' -and -not (Test-ScratchInUse $_.Name) } |
    ForEach-Object {
      # In the catch, $_ is the error.
      $name = $_.Name
      try {
        Remove-Item -Path $_.FullName -Recurse -Force -ErrorAction Stop
        Write-Host "Removed $name"
      } catch {
        Write-Host "Could not remove $name (close editors or stop the process, then run again)"
      }
    }

  # A staging junction from a Set-CurrentJunction killed between the create
  # and the rename. Swept separately from the directories above because it is
  # a reparse point: Remove-Item -Recurse would follow it and delete the
  # target version's contents instead of the link.
  Get-ChildItem -Path $InstallRoot -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\.current\.' } |
    ForEach-Object {
      Remove-Junction $_.FullName
      if (Test-Path -LiteralPath $_.FullName) {
        Write-Host "Could not remove $($_.Name) (close editors or stop the process, then run again)"
      } else {
        Write-Host "Removed $($_.Name)"
      }
    }

  Save-PruneRecord $InstallRoot $remaining
}

function Test-DirectoryEmpty([string]$Dir) {
  return $null -eq (Get-ChildItem -LiteralPath $Dir -Force | Select-Object -First 1)
}

# Remove what this installer and the Cargo launcher create in the root, by
# name, and the root itself only once it is empty: MANGOSTUDIO_INSTALL_DIR may
# name a directory other programs use.
function Invoke-Uninstall([string]$InstallRoot, [string]$BinDir) {
  $entries = @(Get-ChildItem -LiteralPath $InstallRoot -Force -ErrorAction SilentlyContinue)
  $versions = @($entries | Where-Object { (Test-InstalledVersion $_.FullName) -or (Test-PrunePending $_.FullName) })
  # Before anything goes: Windows cannot delete a running program, and an uninstall that stopped
  # there would have removed the `mangostudio stop` that is needed next.
  $running = @($versions | Where-Object { Test-VersionRunning $_.FullName } | Select-Object -First 1)
  if ($running.Count -gt 0) {
    Fail "MangoStudio $($running[0].Name) is in use, so nothing was removed. Run 'mangostudio stop', then uninstall again."
  }

  $originFile = Join-Path $InstallRoot 'install-origin.json'
  $recorded = Get-Prop (Read-OriginRecord $originFile) 'version'
  # Versions that an uninstall which stopped had already renamed aside.
  $setAside = @($entries | Where-Object { $_.Name -match '^\.rollback-\d+\.\d+\.\d+.*-[0-9a-f]{32}$' })
  $installed = $versions.Count -gt 0 -or $recorded -or $setAside.Count -gt 0
  if ($installed) {
    # Junctions before versions, and never through Remove-Item -Recurse.
    foreach ($link in @($entries | Where-Object { $_.Name -match '^(current|\.current\.\d+)$' -and (Test-ReparsePoint $_) })) {
      $target = [string]($link.Target | Select-Object -First 1)
      if (-not (Test-DirectlyInRoot $InstallRoot $target)) { continue }
      if ((Split-Path $target -Leaf) -eq $recorded -or (Test-InstalledVersion $target)) {
        Remove-Junction $link.FullName
      }
    }
    # Renamed before anything in it is deleted: Windows refuses the rename while a
    # file inside is held, which leaves the version whole for the next run.
    foreach ($version in $versions) {
      $aside = ".rollback-$($version.Name)-$([guid]::NewGuid().ToString('N'))"
      try {
        Invoke-WhileHeld { Rename-Item -LiteralPath $version.FullName -NewName $aside -ErrorAction Stop }
      } catch {
        Fail "cannot remove $($version.FullName): $($_.Exception.Message) Close whatever uses it, then uninstall again."
      }
    }
    # Listed again, for the versions just renamed.
    Get-ChildItem -LiteralPath $InstallRoot -Force |
      Where-Object { $_.Name -match '^\.((install|staging|rollback|launcher-staging|launcher-trash)-\d+\.\d+\.\d+.*|launcher-\d+\.\d+\.\d+.*\.lock)$|^install-origin\.json\.tmp\.\d+$' } |
      # The renamed versions last: without a record, they are how the next run finds an install.
      Sort-Object { $_.Name -like '.rollback-*' } |
      ForEach-Object {
        $path = $_.FullName
        try {
          Invoke-WhileHeld { Remove-Item -LiteralPath $path -Recurse -Force }
        } catch {
          Fail "cannot remove ${path}: $($_.Exception.Message) Close whatever uses it, then uninstall again."
        }
      }
  }

  # Last, so that an uninstall that stopped above keeps the PATH entry and the shim,
  # which still starts its version if that one could not be renamed.
  $cmdPath = Get-BinCmdPath $BinDir
  if (Test-DirectlyInRoot $InstallRoot (Get-ShimVersionDir $cmdPath)) {
    Remove-Item -LiteralPath $cmdPath -Force
    Write-Host "Removed $cmdPath"
    # Only a bin directory inside the root is the installer's to remove.
    if ((Test-DirectlyInRoot $InstallRoot $BinDir) -and (Test-DirectoryEmpty $BinDir)) {
      Remove-Item -LiteralPath $BinDir -Force
    }
  }
  # Other programs in the bin directory still need it on the PATH.
  if (-not (Test-Path -LiteralPath $BinDir) -or (Test-DirectoryEmpty $BinDir)) {
    if (Remove-UserPath $BinDir) { Write-Host "Removed $BinDir from your user PATH." }
  }

  if (-not $installed) {
    Write-Host "No MangoStudio install found in $InstallRoot; nothing in it was removed."
    return
  }

  # Last, so that an uninstall that stopped halfway still finds an install.
  if (Test-Path -LiteralPath $originFile) { Remove-Item -LiteralPath $originFile -Force }

  if (Test-DirectoryEmpty $InstallRoot) {
    Remove-Item -LiteralPath $InstallRoot -Force
    Write-Host "Removed $InstallRoot"
  } else {
    Write-Host "Removed MangoStudio from $InstallRoot and kept the directory, which has other files in it"
  }
}

function Invoke-Main {
  # Set here, not at the top of the file: `irm ... | iex` runs the file in the
  # user's own scope, where they would stay on after the install. Every function
  # above inherits them from this one.
  $ErrorActionPreference = 'Stop'
  Set-StrictMode -Version Latest
  # Windows PowerShell 5.1 redraws its progress bar for every block it reads,
  # which takes most of the time of a download.
  $ProgressPreference = 'SilentlyContinue'

  if ($Help) {
    Show-Usage
    return
  }

  $installRoot = Get-InstallRoot
  $binDir = Get-BinDir $installRoot
  $envOrigin = [Environment]::GetEnvironmentVariable('MANGOSTUDIO_INSTALL_ORIGIN')
  $originKind = if ($envOrigin -eq 'upgrade') { 'upgrade' } else { 'installer' }

  if ($Uninstall) {
    Invoke-Uninstall $installRoot $binDir
    return
  }
  if ($Prune) {
    Invoke-Prune $installRoot $binDir
    return
  }
  if ($Rollback) {
    Invoke-Rollback $installRoot $binDir $originKind
    return
  }
  if (-not [string]::IsNullOrWhiteSpace($Use)) {
    Invoke-Use $installRoot $binDir $originKind $Use
    return
  }

  # Only the archive-fetching branches below need to know the host
  # platform/architecture; -Prune/-Use/-Rollback/-Uninstall must never fail
  # because Get-Platform could not classify an unusual PROCESSOR_ARCHITECTURE.
  $platform = Get-Platform

  $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "mangostudio-install-$PID"
  New-Item -ItemType Directory -Force $tempDir | Out-Null
  try {
    if (-not [string]::IsNullOrWhiteSpace($Local)) {
      Install-FromLocalArchive $installRoot $binDir $originKind $platform
    } elseif ($Canary) {
      Install-FromCanary $installRoot $binDir $originKind $platform $tempDir
    } else {
      Install-FromRelease $installRoot $binDir $originKind $platform $tempDir
    }
  } finally {
    if (Test-Path $tempDir) {
      # The install is over by now, so a held download is not worth failing it.
      try {
        Invoke-WhileHeld { Remove-Item $tempDir -Recurse -Force }
      } catch {
        Write-Warning "could not remove the downloads in ${tempDir}: $($_.Exception.Message)"
      }
    }
  }
}

# Run main unless the script is being dot-sourced (e.g. by unit tests that
# want the functions above without the side effects of a full install).
if ($MyInvocation.InvocationName -ne '.') {
  Invoke-Main
}
