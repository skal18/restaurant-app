[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('231061','131113')][string]$Municipality)

$ErrorActionPreference = 'Stop'
$fixtures = @{
  '231061' = @{
    name = 'ピッツェリア ブラチェリア チェザリ'; body = '愛知県名古屋市中区大須3-36-44'; suffix = ''
    town = '大須'; chome = '3'; block = '36'; residence = '44'; official = 'https://www.cesari.jp/'
    tabelog = 'https://tabelog.com/aichi/A2301/A230105/23008274/'
    key = '231061/0004003/036/044'; latitude = 35.158647742D; longitude = 136.902559616D; scale = '25000'
  }
  '131113' = @{
    name = '創作ダイニング とりや'; body = '東京都大田区北千束3-26-12'; suffix = ' 諸星ビルB1F'
    town = '北千束'; chome = '3'; block = '26'; residence = '12'; official = 'https://toriya1220.net/policyabout/'
    tabelog = 'https://tabelog.com/tokyo/A1317/A131711/13229848/'
    key = '131113/0059003/026/012'; latitude = 35.607304900D; longitude = 139.686302775D; scale = '2500'
  }
}

function Get-OfficialZip([string]$Url, [string]$File, [string]$Route) {
  $target = Join-Path $work $File
  $started = [DateTimeOffset]::UtcNow
  $result = [ordered]@{
    kind = 'download'; municipality = $Municipality; route = $Route; url = $Url
    started_at = $started.ToString('o'); finished_at = $null; http_status = $null
    content_length = $null; bytes = $null; sha256 = $null; error = $null
  }
  $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(35))
  $response = $null
  try {
    $response = $client.GetAsync($Url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $deadline.Token).GetAwaiter().GetResult()
    $result.http_status = [int]$response.StatusCode
    $result.content_length = $response.Content.Headers.ContentLength
    if ($result.http_status -ne 200) {
      $result.error = 'http_error'
    } else {
      $body = $response.Content.ReadAsStream()
      $output = [IO.File]::Create($target)
      try {
        $buffer = [byte[]]::new(65536)
        while (($count = $body.ReadAsync($buffer, 0, $buffer.Length, $deadline.Token).GetAwaiter().GetResult()) -gt 0) {
          if ($output.Length + $count -gt 32MB) { throw [IO.InvalidDataException]::new('ZIP size limit') }
          $output.Write($buffer, 0, $count)
        }
      } finally {
        $output.Dispose()
      }
      $zip = [IO.Compression.ZipFile]::OpenRead($target)
      try {
        $csv = @($zip.Entries | Where-Object Name -like '*.csv')
        if ($csv.Count -ne 1 -or $csv[0].Length -gt 256MB) { throw [IO.InvalidDataException]::new('Unexpected ZIP layout') }
      } finally {
        $zip.Dispose()
      }
      $result.bytes = (Get-Item -LiteralPath $target).Length
      $result.sha256 = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  } catch {
    $result.error = $_.Exception.GetBaseException().GetType().Name
  } finally {
    if ($null -ne $response) { $response.Dispose() }
    $deadline.Dispose()
    if ($result.error -and (Test-Path -LiteralPath $target)) { [IO.File]::Delete($target) }
    $result.finished_at = [DateTimeOffset]::UtcNow.ToString('o')
  }
  Write-Host ($result | ConvertTo-Json -Compress)
  return $result
}

function Test-GsiOriginal($Review, [string]$OriginalZip) {
  $zip = [IO.Compression.ZipFile]::OpenRead($OriginalZip)
  try {
    $entry = $zip.Entries | Where-Object Name -like '*.csv'
    $reader = [IO.StreamReader]::new($entry.Open())
    try {
      $reference = $Review.source_record.rsdt_addr_code_rdbl
      $rows = @(& {
        while ($null -ne ($line = $reader.ReadLine())) {
          if ($line.Contains($reference, [StringComparison]::Ordinal)) { $line }
        }
      } | ConvertFrom-Csv -Header municipality,town,block,residence,reference,branch,longitude,latitude,scale |
        Where-Object reference -ceq $reference)
      return $rows.Count -eq 1 -and $rows[0].scale -ceq $Review.source_record.rep_scale -and
        [decimal]$rows[0].latitude -eq [decimal]$Review.coordinate.latitude -and
        [decimal]$rows[0].longitude -eq [decimal]$Review.coordinate.longitude
    } finally {
      $reader.Dispose()
    }
  } finally {
    $zip.Dispose()
  }
}

$work = [IO.Directory]::CreateTempSubdirectory('abr-official-qa-').FullName
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$client = [Net.Http.HttpClient]::new($handler)
$client.DefaultRequestHeaders.UserAgent.ParseAdd('RestaurantApp-coordinate-review/1.0')
try {
  $results = @{}
  foreach ($dataset in 'mt_town','mt_rsdtdsp_blk','mt_rsdtdsp_rsdt','mt_rsdtdsp_rsdt_pos') {
    $file = "${dataset}_city$Municipality.csv.zip"
    $results[$dataset] = Get-OfficialZip "https://data.address-br.digital.go.jp/$dataset/city/$file" $file 'abr_city'
  }
  # The official catalog lists this second town-master link for both municipalities.
  $townFile = "mt_town_city$Municipality.csv.zip"
  $alternateName = "catalog-$townFile"
  $alternate = Get-OfficialZip "https://gov-csv-export-public.s3.ap-northeast-1.amazonaws.com/mt_town/city/$townFile" $alternateName 'official_catalog_alternate'
  $town = $results['mt_town']
  if ($town.error -and !$alternate.error) {
    [IO.File]::Move((Join-Path $work $alternateName), (Join-Path $work $townFile))
    $results['mt_town'] = $alternate
  }
  $gsiCode = $Municipality.Substring(0,5)
  $gsiFile = "gsi-$gsiCode.zip"
  $results['gsi'] = Get-OfficialZip "https://saigai.gsi.go.jp/jusho/download/data/$gsiCode.zip" $gsiFile 'gsi_original'
  $missing = @($results.Keys | Where-Object { $results[$_].error } | Sort-Object)
  $summary = [ordered]@{ kind = 'dry_run'; municipality = $Municipality; status = 'held'; missing = $missing }
  if ($missing.Count -eq 0) {
    if (!$town.error -and !$alternate.error -and $town.sha256 -cne $alternate.sha256) {
      $summary['reason'] = 'town_distributions_differ'
    } else {
      $f = $fixtures[$Municipality]
      $inputRow = @{
        name = $f.name; lg_code = $Municipality; address = $f.body + $f.suffix; address_body = $f.body
        building_suffix = $f.suffix; address_type = 'residential'; town = $f.town; chome = $f.chome
        block = $f.block; residence = $f.residence; official_url = $f.official; tabelog_url = $f.tabelog
      }
      $inputFile = Join-Path $work 'input.json'
      ConvertTo-Json -InputObject @($inputRow) | Set-Content -LiteralPath $inputFile -Encoding utf8
      $report = (& (Join-Path $PSScriptRoot 'abr-raw-review.ps1') -InputJson $inputFile -ArchiveDirectory $work) | ConvertFrom-Json
      $row = $report.outcomes[0]
      $summary['reason'] = $row.raw_result
      if ($row.raw_result -eq 'verified_source_pending_geocoder') {
        $key = $row.address_key
        $summary['address_key'] = "$($key.lg_code)/$($key.machiaza_id)/$($key.blk_id)/$($key.rsdt_id)"
        $summary['coordinate'] = $row.coordinate
        $summary['scale'] = $row.source_record.rep_scale
        $summary['original_match'] = Test-GsiOriginal $row (Join-Path $work $gsiFile)
        $summary['baseline_match'] = $summary.address_key -ceq $f.key -and !$key.rsdt2_id -and
          [decimal]$row.coordinate.latitude -eq $f.latitude -and [decimal]$row.coordinate.longitude -eq $f.longitude -and
          $summary.scale -ceq $f.scale -and $row.point_type -ceq 'basic_number_reference_point'
        if ($summary.original_match -and $summary.baseline_match) {
          $summary.status = 'matched'
          $summary.reason = 'official_csv_original_and_baseline_agree'
        }
      }
    }
  }
  Write-Host ($summary | ConvertTo-Json -Compress -Depth 4)
  if ($summary.status -ne 'matched') { exit 1 }
} finally {
  $client.Dispose()
  [IO.Directory]::Delete($work, $true)
}
