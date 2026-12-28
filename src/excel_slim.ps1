param(
  [Parameter(Mandatory = $true)]
  [string]$Path
)

$ErrorActionPreference = "Stop"
$resolved = (Resolve-Path -LiteralPath $Path).Path
$excel = $null
$wb = $null

function Get-TotalValue($sheet) {
  $used = $sheet.UsedRange
  if ($null -eq $used) { return $null }
  foreach ($cell in $used.Cells) {
    if ([string]$cell.Value2 -ne "合计") { continue }
    $value = $cell.Offset(0, 1).Value2
    if ($null -ne $value -and [string]$value -ne "") { return [string]$value }
  }
  return $null
}

try {
  $excel = New-Object -ComObject Excel.Application
  $excel.Visible = $false
  $excel.DisplayAlerts = $false
  $excel.AskToUpdateLinks = $false
  try { $excel.Calculation = -4135 } catch {}

  $wb = $excel.Workbooks.Open($resolved, 0, $false)
  $keep = $wb.Worksheets.Item(1)
  $keepName = $keep.Name
  $originalTotal = Get-TotalValue $keep
  $keep.Activate() | Out-Null

  $used = $keep.UsedRange
  if ($null -ne $used) {
    try {
      $used.Value2 = $used.Value2
    } catch {
      $used.Copy() | Out-Null
      $used.PasteSpecial(-4163) | Out-Null
      $excel.CutCopyMode = $false
    }
  }

  for ($i = $wb.Worksheets.Count; $i -ge 1; $i--) {
    $ws = $wb.Worksheets.Item($i)
    if ($ws.Name -ne $keepName) {
      $ws.Delete()
    }
  }

  $wb.Save()
  $reducedTotal = Get-TotalValue $keep
  [pscustomobject]@{
    ok = $true
    path = $resolved
    keepSheet = $keepName
    sheetCount = $wb.Worksheets.Count
    originalTotal = $originalTotal
    reducedTotal = $reducedTotal
    totalsMatch = ($null -ne $originalTotal -and $null -ne $reducedTotal -and $originalTotal -eq $reducedTotal)
  } | ConvertTo-Json -Compress
} finally {
  if ($null -ne $wb) {
    $wb.Close($false) | Out-Null
  }
  if ($null -ne $excel) {
    $excel.Quit() | Out-Null
  }
  [System.GC]::Collect()
  [System.GC]::WaitForPendingFinalizers()
}
