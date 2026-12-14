# Inspect the official ABR CSVs without a database connection. This does not run abrg
# or produce a file that can be submitted to the application's coordinate import.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$InputJson,
  [Parameter(Mandatory)][string]$ArchiveDirectory
)

$ErrorActionPreference = 'Stop'
$shops = Get-Content -LiteralPath $InputJson -Raw -Encoding utf8 | ConvertFrom-Json
$asOf = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow, 'Tokyo Standard Time').ToString('yyyy-MM-dd')
$culture = [Globalization.CultureInfo]::InvariantCulture
$timer = [Diagnostics.Stopwatch]::StartNew()
$archives = @{}

function Read-RegionalRows($dataset, $code) {
  $names = @("${dataset}_city${code}.csv.zip", "${dataset}_pref$($code.Substring(0, 2)).csv.zip")
  foreach ($name in $names) {
    $path = Join-Path $ArchiveDirectory $name
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    $file = Get-Item -LiteralPath $path
    if (!$archives.ContainsKey($name)) {
      $level = if ($name -like '*_city*') { 'city' } else { 'pref' }
      $archives[$name] = @{
        file = $name; bytes = $file.Length; sha256 = (Get-FileHash -LiteralPath $path).Hash
        url = "https://data.address-br.digital.go.jp/$dataset/$level/$name"
      }
    }
    return [pscustomobject]@{ Source = $archives[$name]; Rows = @(Read-CityCsv $file.FullName $code) }
  }
  throw "Missing archive for $dataset ($code)"
}

function Read-CityCsv($path, $code) {
  $archive = [IO.Compression.ZipFile]::OpenRead($path)
  try {
    $files = @($archive.Entries | Where-Object Name -like '*.csv')
    if ($files.Count -ne 1) { throw "Expected one CSV in $path" }
    $reader = [IO.StreamReader]::new($files[0].Open(), [Text.Encoding]::UTF8)
    try {
      $columns = $reader.ReadLine()
      if ($columns -notmatch '^"?lg_code"?,') { throw "Unexpected ABR CSV columns in $path" }
      & { $columns; while ($null -ne ($line = $reader.ReadLine())) {
        if ($line -match ('^"?' + $code + '"?,')) { $line }
      } } | ConvertFrom-Csv
    } finally { $reader.Dispose() }
  } finally { $archive.Dispose() }
}

function Test-Effective($row) {
  (!$row.efct_date -or $row.efct_date -le $asOf) -and (!$row.ablt_date -or $row.ablt_date -gt $asOf)
}

function Review-Region($region) {
  $code = $region.Name
  if ($code -notmatch '^\d{6}$') { throw 'Expected a six-digit municipality code' }
  $town = Read-RegionalRows 'mt_town' $code
  $block = Read-RegionalRows 'mt_rsdtdsp_blk' $code
  $residence = Read-RegionalRows 'mt_rsdtdsp_rsdt' $code
  $position = Read-RegionalRows 'mt_rsdtdsp_rsdt_pos' $code
  foreach ($shop in $region.Group) {
    $result = [ordered]@{
      shop = $shop.name; address = $shop.address; address_body = $shop.address_body; building_suffix = $shop.building_suffix
      official_url = $shop.official_url; tabelog_url = $shop.tabelog_url
      eligible = $false; geocoder = 'not_run'; raw_result = $null
      sources = @($town.Source, $block.Source, $residence.Source, $position.Source)
    }
    if ($shop.address -cne "$($shop.address_body)$($shop.building_suffix)") { throw 'Address body and building suffix must preserve the entire address' }
    if ($shop.address_type -ne 'residential') {
      $result.raw_result = 'parcel_out_of_scope'
      [pscustomobject]$result
      continue
    }
    $numberSuffix = @($shop.chome, $shop.block, $shop.residence, $shop.branch) |
      Where-Object { $_ -ne $null -and $_ -ne '' }
    if (@($numberSuffix).Count -lt 3 -or @($numberSuffix | Where-Object { $_ -notmatch '^\d+$' }).Count -gt 0 -or
        !$shop.address_body.EndsWith($shop.town + ($numberSuffix -join '-'), [StringComparison]::Ordinal)) {
      throw 'The town and every residential address number must match the complete address body'
    }
    $ids = @($town.Rows | Where-Object {
      $_.oaza_cho -ceq $shop.town -and [string]$_.chome_number -ceq [string]$shop.chome -and
      [string]$_.koaza -ceq [string]$shop.koaza -and (Test-Effective $_)
    } | Select-Object -ExpandProperty machiaza_id -Unique)
    $blocks = @($block.Rows | Where-Object {
      $ids.Count -eq 1 -and $_.machiaza_id -ceq $ids[0] -and $_.blk_num -ceq $shop.block -and (Test-Effective $_)
    } | Select-Object -ExpandProperty blk_id -Unique)
    $addresses = @($residence.Rows | Where-Object {
      $blocks.Count -eq 1 -and $_.machiaza_id -ceq $ids[0] -and $_.blk_id -ceq $blocks[0] -and
      $_.blk_num -ceq $shop.block -and $_.rsdt_num -ceq $shop.residence -and
      [string]$_.rsdt_num2 -ceq [string]$shop.branch -and (Test-Effective $_) -and
      $_.rsdt_addr_flg -eq '1' -and $_.rsdt_addr_mtd_code -eq '1'
    } | Select-Object lg_code,machiaza_id,blk_id,rsdt_id,rsdt2_id -Unique)
    $result.town_matches = $ids.Count
    $result.block_matches = $blocks.Count
    $result.residence_matches = $addresses.Count
    if ($addresses.Count -ne 1) {
      $result.raw_result = 'residence_not_unique_or_missing'
      [pscustomobject]$result
      continue
    }
    $match = $addresses[0]
    $points = @($position.Rows | Where-Object {
      $_.machiaza_id -ceq $match.machiaza_id -and $_.blk_id -ceq $match.blk_id -and
      $_.rsdt_id -ceq $match.rsdt_id -and $_.rsdt2_id -ceq $match.rsdt2_id
    })
    $result.point_matches = $points.Count
    $result.address_key = $match
    if ($points.Count -ne 1) {
      $result.raw_result = 'point_not_unique_or_missing'
      [pscustomobject]$result
      continue
    }
    $point = $points[0]
    $lat = $lon = 0.0
    $valid = [double]::TryParse($point.rep_lat, [Globalization.NumberStyles]::Float, $culture, [ref]$lat) -and
      [double]::TryParse($point.rep_lon, [Globalization.NumberStyles]::Float, $culture, [ref]$lon) -and
      [double]::IsFinite($lat) -and [double]::IsFinite($lon) -and
      $lat -ge 20 -and $lat -le 46 -and $lon -ge 122 -and $lon -le 154
    $result.coordinate = if ($valid) { @{ latitude = $lat; longitude = $lon } } else { $null }
    $result.point_type = switch ($point.basic_rsdt_div) {
      '0' { 'basic_number_reference_point' }
      '1' { 'residence_number_reference_point' }
    }
    $result.source_record = $point | Select-Object rep_srid,rep_scale,rep_src_code,rsdt_addr_code_rdbl,rsdt_addr_data_mnt_date
    $result.raw_result = if (
      $valid -and $result.point_type -and $point.rep_srid -eq 'EPSG:6668' -and $point.rep_scale -in @('2500', '25000') -and
      $point.rep_src_code -eq '1' -and $point.rsdt_addr_flg -eq '1' -and $point.rsdt_addr_mtd_code -eq '1' -and
      $point.rsdt_addr_code_rdbl
    ) { 'verified_source_pending_geocoder' } else { 'source_quality_or_bounds_rejected' }
    [pscustomobject]$result
  }
}

$results = @($shops | Group-Object lg_code | ForEach-Object { Review-Region $_ })
[pscustomobject]@{
  mode = 'official_csv_review_only'
  as_of = $asOf
  attribution = 'デジタル庁「アドレス・ベース・レジストリ」をもとにRestaurant Appが確認用に加工'
  processing = '自治体と住所IDで照合・抽出。座標値の補間や座標系変換は行わない。'
  seconds = [Math]::Round($timer.Elapsed.TotalSeconds, 2)
  archive_bytes = ($archives.Values | ForEach-Object bytes | Measure-Object -Sum).Sum
  outcomes = $results
} | ConvertTo-Json -Depth 10
