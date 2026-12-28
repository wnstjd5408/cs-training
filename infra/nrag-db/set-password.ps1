#Requires -Version 7.3
<#
.SYNOPSIS
  DB 사용자 하나의 비밀번호를 새로 만들어 DB와 Secrets Manager 시크릿에 함께 넣는다(MEG-306). 사람이 실행한다.
  -Kind reader·writer는 노트 검색 DB(nrag_<env>), owner·authenticator·backup은 원본 DB(cs_<env>)의 로그인 역할이다(MEG-363).

.DESCRIPTION
  1. 영문·숫자 40자 비밀번호를 메모리에서 만든다. 파일이나 화면에 쓰지 않는다.
  2. 마스터 시크릿으로 ALTER ROLE ... PASSWORD를 실행한다. 파라미터 그룹이 scram-sha-256으로 저장한다.
  3. 시크릿에 {"username","password"}를 넣는다(Data API가 읽는 형식).
  4. 그 시크릿으로 Data API에 SELECT current_user를 보내 접속을 확인한다.
  비밀번호는 aws CLI 인수로 넘어가므로 실행하는 동안 이 PC의 프로세스 목록에서 보일 수 있다. 공용 PC에서는 실행하지 않는다.
  1단계(ALTER ROLE)가 실패하면 PostgreSQL 오류 로그에 그 문장이 비밀번호째 남을 수 있다. 다시 실행해 비밀번호를 바꾼다.
  다시 실행하면 비밀번호를 새로 바꾼다(교체). 2단계 뒤에 실패하면 다시 실행하면 된다.
  교체하면 1단계와 2단계 사이에 이 시크릿을 쓰는 호출이 실패한다. 앱·동기화가 쉬는 동안 교체한다.
  AWS CLI v2 설치본(aws.exe)이 필요하다. 실행 전에 DB 사용자가 있는지 먼저 확인한다.
  바꾸기 전에 클러스터·마스터 시크릿·사용자 시크릿이 모두 -Owner의 한 세트인지 확인한다(nrag-target.ps1, 읽기 전용).

.EXAMPLE
  ./set-password.ps1 -Kind reader -Environment stg -Owner <owner> -ClusterArn $cluster -MasterSecretArn $master -UserSecretArn $secrets.'reader-stg'
#>
param(
  [Parameter(Mandatory)] [ValidateSet('reader', 'writer', 'owner', 'authenticator', 'backup')] [string] $Kind,
  [Parameter(Mandatory)] [ValidateSet('stg', 'prd')] [string] $Environment,
  [Parameter(Mandatory)] [string] $Owner,
  [Parameter(Mandatory)] [ValidatePattern('^arn:aws:rds:')] [string] $ClusterArn,
  [Parameter(Mandatory)] [ValidatePattern('^arn:aws:secretsmanager:')] [string] $MasterSecretArn,
  [Parameter(Mandatory)] [ValidatePattern('^arn:aws:secretsmanager:')] [string] $UserSecretArn,
  [string] $Region = 'ap-northeast-2'
)

$ErrorActionPreference = 'Stop'

# 원본 DB의 역할은 db/migrations/cluster/00_roles.sql, 노트 검색 역할은 01_roles.sql이 만든다.
$app = $Kind -in 'owner', 'authenticator', 'backup'
$user = $app ? "cs_${Kind}_${Environment}" : "nrag_${Kind}_${Environment}"
$database = $app ? "cs_$Environment" : "nrag_$Environment"
$secretPrefix = $app ? 'cs-db' : 'nrag'
$rolesFile = $app ? 'db/migrations/cluster/00_roles.sql' : '01_roles.sql'

# PowerShell 7.3+는 .exe에 따옴표를 그대로 넘기지만, pip로 깔린 aws.cmd에는 옛 방식으로 넘겨 시크릿 JSON이 깨진다.
if ((Get-Command aws -CommandType Application | Select-Object -First 1).Source -notmatch '\.exe$') {
  throw "AWS CLI v2 설치본(aws.exe)이 필요하다. 지금 aws: $((Get-Command aws).Source)"
}

# 클러스터·마스터 시크릿·사용자 시크릿이 모두 -Owner의 한 세트인지 확인한다. 아무것도 바꾸기 전에 한다.
. (Join-Path $PSScriptRoot 'nrag-target.ps1')
Assert-NragTarget -Owner $Owner -ClusterArn $ClusterArn -MasterSecretArn $MasterSecretArn -Region $Region `
  -UserSecretArn $UserSecretArn -SecretPrefix $secretPrefix -Kind $Kind -Environment $Environment

# 사용자가 없으면 ALTER ROLE이 실패하고, PostgreSQL이 실패한 문장을 비밀번호째 오류 로그에 남긴다. 먼저 확인한다.
$exists = aws rds-data execute-statement --region $Region --resource-arn $ClusterArn --secret-arn $MasterSecretArn `
  --database postgres --sql "SELECT count(*) FROM pg_roles WHERE rolname = '$user'" --output text --query 'records[0][0].longValue'
if ($LASTEXITCODE -or $exists -ne '1') { throw "0/3 DB 사용자 $user 가 없다(결과: $exists). $rolesFile -Environment $Environment 를 먼저 적용한다." }

$chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
$pw = -join (1..40 | ForEach-Object { $chars[[System.Security.Cryptography.RandomNumberGenerator]::GetInt32($chars.Length)] })

try {
  # 비밀번호는 영문·숫자뿐이라 SQL 문자열에 그대로 넣어도 따옴표가 깨지지 않는다.
  aws rds-data execute-statement --region $Region --resource-arn $ClusterArn --secret-arn $MasterSecretArn `
    --database postgres --sql "ALTER ROLE $user PASSWORD '$pw'" --output text --query numberOfRecordsUpdated | Out-Null
  if ($LASTEXITCODE) { throw "1/3 ALTER ROLE $user 실패. $rolesFile 을 먼저 적용했는지 본다." }
  "1/3 DB 비밀번호 설정: $user"

  $secret = @{ username = $user; password = $pw } | ConvertTo-Json -Compress
  aws secretsmanager put-secret-value --region $Region --secret-id $UserSecretArn --secret-string $secret --query VersionId --output text | Out-Null
  if ($LASTEXITCODE) { throw "2/3 시크릿 저장 실패. 이 스크립트를 다시 실행하면 비밀번호를 새로 만든다." }
  "2/3 시크릿 저장"
} finally {
  Remove-Variable pw, secret -ErrorAction SilentlyContinue
}

$check = aws rds-data execute-statement --region $Region --resource-arn $ClusterArn --secret-arn $UserSecretArn `
  --database $database --sql 'SELECT current_user' --output text --query 'records[0][0].stringValue'
if ($LASTEXITCODE -or $check -ne $user) { throw "3/3 접속 확인 실패(결과: $check). 시크릿과 $database 의 CONNECT 권한을 본다." }
"3/3 Data API 접속 확인: $check"
