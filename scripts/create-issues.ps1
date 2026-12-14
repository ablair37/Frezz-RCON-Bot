# Creates labels, milestones, issues (from scripts/tasks.json) and the "Frezz" Projects board.
# Safe to re-run: existing labels/milestones/issues (matched by title) are skipped.
# Requires: gh CLI, logged in with project scope:  gh auth refresh -s project
param([string]$Repo = "ablair37/Frezz-RCON-Bot", [string]$Owner = "ablair37")
$ErrorActionPreference = "Stop"

$labels = @{
  "status: claimed" = "fbca04"; "status: blocked" = "d93f0b"; "status: needs-review" = "0e8a16"
}
"rcon discord ingame moderation warns automod gameplay status admin db config infra docs".Split(" ") |
  ForEach-Object { $labels["area: $_"] = "1d76db" }
$existingLabels = gh label list -R $Repo --limit 200 --json name | ConvertFrom-Json | ForEach-Object name
foreach ($l in $labels.Keys) { if ($existingLabels -notcontains $l) { gh label create $l -R $Repo --color $labels[$l] | Out-Null; "label: $l" } }

$milestones = [ordered]@{
  M1 = "M1 Foundation"; M2 = "M2 Visibility"; M3 = "M3 Moderation core"; M4 = "M4 Warns + AutoMod"
  M5 = "M5 Gameplay"; M6 = "M6 Admin tooling"; M7 = "M7 Data import"
}
$existingMs = gh api "repos/$Repo/milestones?state=all&per_page=100" | ConvertFrom-Json | ForEach-Object title
foreach ($t in $milestones.Values) { if ($existingMs -notcontains $t) { gh api "repos/$Repo/milestones" -f title=$t | Out-Null; "milestone: $t" } }

# Project board
$proj = gh project list --owner $Owner --format json | ConvertFrom-Json
$board = $proj.projects | Where-Object title -eq "Frezz" | Select-Object -First 1
if (-not $board) { $board = gh project create --owner $Owner --title "Frezz" --format json | ConvertFrom-Json; "project: Frezz #$($board.number)" }
gh project link $board.number --owner $Owner --repo $Repo 2>$null | Out-Null

$tasks = Get-Content (Join-Path $PSScriptRoot "tasks.json") -Raw | ConvertFrom-Json
$existing = gh issue list -R $Repo --state all --limit 500 --json number,title | ConvertFrom-Json
$num = @{}
foreach ($i in $existing) { foreach ($t in $tasks) { if ($t.title -eq $i.title) { $num[$t.key] = $i.number } } }

foreach ($t in $tasks) {
  if ($num.ContainsKey($t.key)) { "skip #$($num[$t.key]) $($t.title)"; continue }
  $deps = if ($t.deps.Count) { ($t.deps | ForEach-Object { if ($num[$_]) { "#$($num[$_])" } else { $_ } }) -join ", " } else { "none" }
  $body = "### Goal`n$($t.title)`n`n### Area`n$($t.paths)`n`n### Old-bot reference`n$($t.ref)`n`n### Done when`n$($t.done)`n`n### Depends on`n$deps`n`n_Read AGENTS.md before claiming._"
  $tmp = New-TemporaryFile; Set-Content $tmp $body -Encoding utf8
  $url = gh issue create -R $Repo --title $t.title --body-file $tmp --label "area: $($t.area)" --milestone $milestones[$t.m]
  Remove-Item $tmp
  $num[$t.key] = [int]($url -split "/")[-1]
  gh project item-add $board.number --owner $Owner --url $url | Out-Null
  "created #$($num[$t.key]) $($t.title)"
}
"Done. Board: https://github.com/users/$Owner/projects/$($board.number)"
