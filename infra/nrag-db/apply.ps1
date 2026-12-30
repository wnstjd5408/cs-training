#Requires -Version 7.3
<#
.SYNOPSIS
  infra/nrag-db/의 SQL 파일 하나를 RDS Data API로 문장마다 실행한다(MEG-306 A6). 사람이 실행한다.

.DESCRIPTION
  - 줄 전체가 주석(--)인 줄을 빼고, 줄 끝의 세미콜론으로 문장을 나눈다. 줄 끝의 세미콜론만 문장을 끝내므로 DO 블록은 한 줄로 쓴다. 줄 끝 주석은 쓰지 않는다.
  - 연속 공백을 한 칸으로 줄인다. 문자열 리터럴 안의 공백도 줄어드니 공백이 의미 있는 리터럴을 쓰지 않는다.
  - -Environment를 주면 -Database는 postgres 또는 nrag_<env>만 받는다.
  - 원본 DB의 클러스터 SQL(db/migrations/cluster/)도 이 스크립트로 적용한다. -File에 상대 경로를 준다(MEG-363).
  - 보내기 전에 -ClusterArn이 -Owner의 <owner>-nrag-aurora인지, -SecretArn이 그 클러스터의 마스터 시크릿인지 확인한다(nrag-target.ps1).
  - {{env}}를 -Environment 값으로 바꾼다. 파일에 {{env}}가 있는데 -Environment가 없으면 실행하지 않는다.
  - 문장마다 따로 보낸다(트랜잭션 없이 자동 커밋). 실패하면 그 자리에서 멈춘다. 앞 문장은 이미 적용됐다.
  - SQL은 임시 JSON 파일(--cli-input-json)로 넘겨 따옴표·$ 해석 문제를 피한다. 이 파일들에는 비밀값이 없다.
  - -DryRun이면 보낼 문장만 출력하고 AWS를 부르지 않는다.

.EXAMPLE
  ./apply.ps1 -File 02_schema.sql -Environment stg -Database nrag_stg -Owner <owner> -ClusterArn $cluster -SecretArn $master -DryRun
#>
param(
  [Parameter(Mandatory)] [string] $File,
  [ValidateSet('stg', 'prd')] [string] $Environment,
  [Parameter(Mandatory)] [ValidatePattern('^[a-z_][a-z0-9_]*$')] [string] $Database,
  [Parameter(Mandatory)] [string] $Owner,
  [Parameter(Mandatory)] [ValidatePattern('^arn:aws:rds:')] [string] $ClusterArn,
  [Parameter(Mandatory)] [ValidatePattern('^arn:aws:secretsmanager:')] [string] $SecretArn,
  [string] $Region = 'ap-northeast-2',
  [switch] $DryRun
)

$ErrorActionPreference = 'Stop'

$path = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot $File)
$text = Get-Content -LiteralPath $path -Raw -Encoding utf8

if ($text.Contains('{{env}}')) {
  if (-not $Environment) { throw "$File 에 {{env}}가 있다. -Environment stg 또는 -Environment prd를 준다." }
  $text = $text.Replace('{{env}}', $Environment)
}
# 다른 환경 DB에 이 환경 사용자 권한을 주는 실수를 막는다(A2). postgres는 00·01 파일용이다.
if ($Environment -and $Database -notin @('postgres', "nrag_$Environment")) {
  throw "-Environment $Environment 이면 -Database는 postgres 또는 nrag_$Environment 이다(받은 값: $Database)."
}

$lines = $text -split "`r?`n" | Where-Object { $_.Trim() -notmatch '^--' }
$statements = (($lines -join "`n") -split ";\s*(?:`n|$)") |
  ForEach-Object { ($_ -replace '\s+', ' ').Trim() } |
  Where-Object { $_ }

"$File -> $Database ($($statements.Count)개 문장)$(if ($DryRun) { ', DryRun' })"

# 실제로 보낼 때만: 클러스터가 -Owner의 것이고 시크릿이 그 클러스터의 마스터 시크릿인지 확인한다(읽기 전용 호출).
if (-not $DryRun) {
  . (Join-Path $PSScriptRoot 'nrag-target.ps1')
  Assert-NragTarget -Owner $Owner -ClusterArn $ClusterArn -MasterSecretArn $SecretArn -Region $Region
}

$tmp = New-TemporaryFile
try {
  $i = 0
  foreach ($sql in $statements) {
    $i++
    if ($DryRun) { "[$i] $sql"; continue }

    @{
      resourceArn        = $ClusterArn
      secretArn          = $SecretArn
      database           = $Database
      sql                = $sql
      formatRecordsAs    = 'JSON'
    } | ConvertTo-Json -Compress | Set-Content -LiteralPath $tmp -Encoding utf8NoBOM

    $out = aws rds-data execute-statement --region $Region --cli-input-json "file://$($tmp.FullName)" --output json
    if ($LASTEXITCODE) { throw "[$i] 실패. 위 오류를 보고 고친 뒤 남은 문장부터 다시 실행한다: $sql" }

    $result = $out | ConvertFrom-Json
    if ($result.formattedRecords) {
      "[$i] $($sql.Substring(0, [Math]::Min(60, $sql.Length)))..."
      $result.formattedRecords
    } else {
      "[$i] OK"
    }
  }
} finally {
  Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
}
