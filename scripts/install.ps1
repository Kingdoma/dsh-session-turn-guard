# 把 dsh-session-turn-guard 装进某个 DSH profile。
# 幂等：重复运行只会覆盖包体，并保证 cordis.patch.yml 里只有一份 insert 块。
#
#   pwsh -File .\scripts\install.ps1              # 默认 profile: web，位置取 $env:DSH_HOME
#   pwsh -File .\scripts\install.ps1 -Profile tui -DshHome D:\dsh-data
#   pwsh -File .\scripts\install.ps1 -Providers 'my-gateway' -Threshold 90
[CmdletBinding()]
param(
	[string]$Profile = 'web',
	[string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }),
	[string]$Providers = '',
	[string]$Models = '',
	[int]$Threshold = 90,
	[string]$Mode = 'compact-and-new-session',
	[int]$MaxRotations = 1,
	[switch]$NoTrace
)

$ErrorActionPreference = 'Stop'

$source = Split-Path -Parent $PSScriptRoot
$profileDir = Join-Path $DshHome "profiles\$Profile"
$target = Join-Path $profileDir 'node_modules\dsh-session-turn-guard'
$patchFile = Join-Path $profileDir 'cordis.patch.yml'
$traceFile = Join-Path $DshHome 'dsh-session-turn-guard\trace.jsonl'
$marker = '# --- session turn guard'

Write-Host "package : $source"
Write-Host "profile : $profileDir"

if (-not (Test-Path $patchFile)) { throw "profile patch not found: $patchFile" }

# 1) 包体
if (Test-Path $target) { Remove-Item $target -Recurse -Force }
New-Item -ItemType Directory -Path $target | Out-Null
Copy-Item (Join-Path $source '*') $target -Recurse -Force
Write-Host "copied   -> $target"

# 2) 摘掉旧的 insert 块（保留其后可能存在的其它条目）
Copy-Item $patchFile "$patchFile.bak" -Force
$raw = [System.IO.File]::ReadAllText($patchFile)
$cut = $raw.IndexOf($marker)
if ($cut -ge 0) {
	$head = $raw.Substring(0, $cut).TrimEnd()
	$tail = $raw.Substring($cut)
	$lines = @($tail -split "`r?`n")
	$i = 0
	while ($i -lt $lines.Count -and ($lines[$i].Trim() -eq '' -or $lines[$i] -match '^\s*#')) { $i++ }
	if ($i -lt $lines.Count -and $lines[$i] -match '^-\s*insert:\s*$') {
		$i++
		while ($i -lt $lines.Count -and ($lines[$i].Trim() -eq '' -or $lines[$i] -match '^\s+\S')) { $i++ }
	}
	$rest = if ($i -lt $lines.Count) { ($lines[$i..($lines.Count - 1)] -join "`n") } else { '' }
	$rebuilt = ($head + "`n`n" + $rest).TrimEnd() + "`n"
	[System.IO.File]::WriteAllText($patchFile, $rebuilt, [System.Text.UTF8Encoding]::new($false))
	Write-Host 'removed previous insert block'
}

$traceLine = if ($NoTrace) { '' } else { "`n        traceFile: '$(($traceFile -replace '\\','/'))'" }
$block = @"

$marker -------------------------------------------------------
# Providers that cap model replies per conversation get an automatic handoff:
# at the threshold the session is compacted (the model writes the work summary)
# and a fresh session is opened with that summary as its first message.
- insert:
    - id: session-turn-guard
      name: dsh-session-turn-guard
      config:
        enabled: true
        providers: '$Providers'
        models: '$Models'
        thresholdSteps: $Threshold
        mode: $Mode
        maxRotationsPerSession: $MaxRotations$traceLine
"@
[System.IO.File]::AppendAllText($patchFile, $block, [System.Text.UTF8Encoding]::new($false))
Write-Host 'patch entry appended'

# 3) 校验：YAML 可解析，且 insert 条目恰好一条
$dshRoot = Split-Path -Parent $DshHome
$probe = "const fs=require('fs');const path=require('path');" +
	"const candidates=['js-yaml',path.join('$($dshRoot -replace '\\','/')','node_modules','js-yaml'),path.join('$($source -replace '\\','/')','node_modules','js-yaml')];" +
	"let yaml;for(const c of candidates){try{yaml=require(c);break}catch{}}if(!yaml)throw new Error('js-yaml not found; run this from a machine with dsh installed');" +
	"const d=yaml.load(fs.readFileSync('$(($patchFile -replace '\\','/'))','utf8'));" +
	"const ins=d.flatMap(e=>e.insert??[]);console.log(JSON.stringify(ins.map(i=>i.id)))"
$check = node -e $probe 2>&1
Write-Host "insert entries: $check"
$count = ([regex]::Matches([string]$check, 'session-turn-guard')).Count
if ($count -ne 1) { throw "validation failed: expected exactly one entry, got $count" }

Write-Host ''
Write-Host 'done. the host half hot-reloads; the settings page needs one dsh restart + page reload.'
if (-not $NoTrace) { Write-Host "trace: Get-Content '$traceFile' -Tail 5" }
