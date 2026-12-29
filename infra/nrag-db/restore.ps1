#Requires -Version 7.4
<#
.SYNOPSIS
  Aurora 복원에 쓰는 함수 모음(MEG-366). 사람이 실행한다. 불러오기만 해서는 아무것도 만들거나 바꾸지 않는다.
  절차: docs/aurora-restore.md(실제 손상), docs/aurora-restore-drill.md(복원 시험)

.DESCRIPTION
  - 앞에 점을 찍어 부른다. 창을 닫았으면 같은 줄을 다시 부르면 이어서 한다. 되돌릴 시각 같은 값은 이 PC의
    %LOCALAPPDATA%\cs-restore\<복원 클러스터 이름>에 저장한다. ARN과 체크섬이 들어 있으므로 다른 곳에 옮기지 않는다. 비밀번호는 없다.
  - 만들기·바꾸기·지우기는 <owner>-restore-<날짜> 클러스터에만 한다. 원래 클러스터 <owner>-nrag-aurora의 설정은 읽기만 한다.
  - 원래 클러스터에 보내는 SQL은 시험용 DB(restore_drill) 밖이면 -AllowSource가 있어야 한다.
  - 오래 걸리는 함수는 중간에 멈춰도 다시 실행하면 이어서 한다.
  AWS CLI v2 설치본(aws.exe)과 infra/nrag-aurora, infra/db-job의 Terraform 출력이 필요하다.

.EXAMPLE
  . ./infra/nrag-db/restore.ps1 -Owner <owner> -Environment stg -Date <yyyymmdd>
#>
param(
  [Parameter(Mandatory)] [ValidatePattern('^[a-z][a-z0-9-]*\z', Options = 'None')] [string] $Owner,
  [Parameter(Mandatory)] [ValidateSet('stg', 'prd', IgnoreCase = $false)] [string] $Environment,
  [Parameter(Mandatory)] [ValidatePattern('^\d{8}\z')] [string] $Date
)

if ($MyInvocation.InvocationName -ne '.') { throw '앞에 점을 찍어 부른다: . ./infra/nrag-db/restore.ps1 ...' }

# 다른 환경으로 하던 일이면 변수와 함수를 정의하기 전에 멈춘다. 뒤의 줄을 이어 붙여 넣어도 다른 환경에서 실행되지 않는다.
# 환경만 저장돼 있으면 아직 한 일이 없으므로 바꿀 수 있다.
$saved = Join-Path $env:LOCALAPPDATA "cs-restore/$Owner-restore-$Date/state.xml"
$saved = (Test-Path -LiteralPath $saved) ? (Import-Clixml -LiteralPath $saved) : @{}
if ($saved.Count -gt 1 -and $saved.Environment -cne $Environment) {
  throw "이 날짜의 복원은 $($saved.Environment) 환경으로 시작했다. -Environment $($saved.Environment)로 다시 불러온다. 다른 환경의 새 일이면 -Date를 바꾼다."
}

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true   # aws가 실패하면 그 자리에서 멈춘다.
$env:AWS_PAGER = ''

$r = 'ap-northeast-2'
$o = $Owner
$e = $Environment
$src = "$o-nrag-aurora"
$dst = "$o-restore-$Date"
$copyFamily = "$o-cs-db-restore-$e"
$stateDir = Join-Path $env:LOCALAPPDATA "cs-restore/$dst"

# ---------------------------------------------------------------------------
# 기록과 저장한 값
# ---------------------------------------------------------------------------

function Mark([string] $Text) {
  $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $Text
  $line
  Add-Content -LiteralPath (Join-Path $stateDir 'log.txt') -Value $line -Encoding utf8
}

function Read-RestoreState {
  $file = Join-Path $stateDir 'state.xml'
  (Test-Path -LiteralPath $file) ? (Import-Clixml -LiteralPath $file) : @{}
}

function Get-RestoreState([string] $Name, [switch] $Optional) {
  $value = (Read-RestoreState)[$Name]
  if (-not $value -and -not $Optional) { throw "저장된 값이 없다: ${Name}. 이 값을 정하는 앞 단계를 먼저 한다." }
  $value
}

function Set-RestoreState([string] $Name, $Value) {
  if (-not $Value) { throw "빈 값은 저장하지 않는다: $Name" }
  $state = Read-RestoreState
  $state[$Name] = $Value
  $state | Export-Clixml -LiteralPath (Join-Path $stateDir 'state.xml')
}

function Clear-RestoreState([string[]] $Names) {
  $state = Read-RestoreState
  $Names | ForEach-Object { $state.Remove($_) }
  $state | Export-Clixml -LiteralPath (Join-Path $stateDir 'state.xml')
}

function Wait-Until([string] $What, [int] $Minutes, [scriptblock] $Ready) {
  $deadline = (Get-Date).AddMinutes($Minutes)
  while (-not (& $Ready)) {
    if ((Get-Date) -gt $deadline) { throw "${Minutes}분 안에 끝나지 않았다: ${What}. 같은 명령을 다시 실행하면 이어서 기다린다." }
    Start-Sleep 20
  }
}

# ---------------------------------------------------------------------------
# 조회와 검사
# ---------------------------------------------------------------------------

function Assert-Restored {
  if ($dst -cnotmatch "^$([regex]::Escape($o))-restore-\d{8}\z") { throw "복원용 이름이 아니다: $dst" }
}

function Get-Cluster([string] $Id) {
  (aws rds describe-db-clusters --region $r --db-cluster-identifier $Id --output json | ConvertFrom-Json).DBClusters[0]
}

# 없으면 빈 값이다.
function Get-ClusterStatus([string] $Id) {
  aws rds describe-db-clusters --region $r --query "DBClusters[?DBClusterIdentifier=='$Id'].DBClusterIdentifier | [0]" --output text |
    Where-Object { $_ -ceq $Id } | ForEach-Object { (Get-Cluster $Id).Status }
}

function Get-RestoredInstance {
  $all = (aws rds describe-db-instances --region $r --output json | ConvertFrom-Json).DBInstances
  $all | Where-Object { $_.DBClusterIdentifier -ceq $dst }
}

# 비교할 설정만 뽑는다. 복구 가능 시각처럼 저절로 바뀌는 값은 뺀다.
function Get-SourceState {
  Get-Cluster $src | Select-Object DBClusterArn, Endpoint, EngineVersion, DBClusterParameterGroup, DBSubnetGroup,
    VpcSecurityGroups, ServerlessV2ScalingConfiguration, BackupRetentionPeriod, DeletionProtection, HttpEndpointEnabled,
    KmsKeyId, @{ n = 'Secret'; e = { $_.MasterUserSecret.SecretArn } }, DBClusterMembers | ConvertTo-Json -Depth 6 -Compress
}

# 처음 한 번만 저장한다. 다시 불러도 처음 값을 지킨다.
function Save-SourceState {
  if (-not (Get-RestoreState Before -Optional)) {
    Set-RestoreState Purge (Get-PurgeState)
    Set-RestoreState Before (Get-SourceState)
  }
  Mark "원래 클러스터의 설정을 저장했다. 정리 예약: $(Get-RestoreState Purge)"
}

# 원래 클러스터의 만료 대화 정리 예약: 켜짐, 꺼짐, 없음
function Get-PurgeState {
  if (-not (Invoke-Sql source postgres "SELECT to_regclass('cron.job') IS NOT NULL AS v" -AllowSource).v) { return '없음' }
  $job = @(Invoke-Sql source postgres "SELECT active FROM cron.job WHERE jobname = 'agent-purge-expired-$e'" -AllowSource | Where-Object { $_ })
  if ($job.Count -gt 1) { throw "정리 예약이 $($job.Count)개다. 하나여야 한다." }
  if ($job.Count -eq 0) { return '없음' }
  $job[0].active ? '켜짐' : '꺼짐'
}

# 관리형 시크릿은 클러스터를 지우면 함께 지워진다. 원래 시크릿을 함께 쓰면 지우면 안 된다.
function Assert-OwnSecret($Cluster) {
  $arn = $Cluster.MasterUserSecret.SecretArn
  if ($arn -and ($arn -ceq $master -or $arn -ceq $masterInState)) {
    throw '원래 클러스터의 마스터 시크릿을 함께 쓰고 있다. 클러스터를 지우지 않는다. Remove-RestoredInstance로 인스턴스만 지워 ACU 요금을 멈추고 AWS 지원에 묻는다.'
  }
}

function Set-RestoreTime([string] $Utc) {
  if ($Utc -cnotmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\z') { throw '되돌릴 시각은 2026-12-30T05:10:00Z 꼴의 UTC다.' }
  if (Get-ClusterStatus $dst) { throw "$dst 가 이미 있다. 시각을 바꾸려면 Remove-RestoredCluster로 먼저 지운다." }
  Clear-RestoreState AfterAt, Good, Copied   # 앞서 정한 시각의 값으로 통과하지 않게 한다.
  Set-RestoreState T $Utc
  Mark "되돌릴 시각: $Utc"
}

# ---------------------------------------------------------------------------
# SQL과 ECS 작업
# ---------------------------------------------------------------------------

function Invoke-Sql {
  param(
    [Parameter(Mandatory)] [ValidateSet('source', 'restored')] [string] $On,
    [Parameter(Mandatory)] [string] $Database,
    [Parameter(Mandatory)] [string] $Sql,
    [ValidateSet('master', 'owner', 'backup')] [string] $As = 'master',
    [switch] $AllowSource
  )
  if ($On -eq 'source') {
    if ($Database -cne 'restore_drill' -and -not $AllowSource) { throw "원래 클러스터의 $Database 에는 보내지 않는다." }
    $arn = $cluster; $login = $master
  } else {
    Assert-Restored
    $d = Get-Cluster $dst
    Assert-OwnSecret $d
    $arn = $d.DBClusterArn; $login = $d.MasterUserSecret.SecretArn
  }
  if ($As -ne 'master') { $login = $secrets."$As-$e" }
  if (-not $arn -or -not $login) { throw "접속할 클러스터나 시크릿을 찾지 못했다: $On, $As" }
  $out = aws rds-data execute-statement --region $r --resource-arn $arn --secret-arn $login --database $Database `
    --sql $Sql --format-records-as JSON --output json | ConvertFrom-Json
  if ($out.formattedRecords) { $out.formattedRecords | ConvertFrom-Json }
}

# 작업 하나를 실행하고 끝날 때까지 기다린 뒤 로그를 돌려준다. 실패하면 멈춘다.
function Invoke-Task([string] $Family, [string] $Container, [string] $Prefix, [string] $Overrides = '{}') {
  $task = aws ecs run-task --region $r --cluster "$o-cs-app" --launch-type FARGATE --task-definition $Family `
    --network-configuration $net --overrides $Overrides --tags "key=Owner,value=$o" --query 'tasks[0].taskArn' --output text
  if ($task -notmatch '^arn:') { throw '작업을 시작하지 못했다.' }
  $id = $task.Split('/')[-1]
  Mark "작업 시작: $id" | Out-Host
  Wait-Until "작업 $id" 720 {
    (aws ecs describe-tasks --region $r --cluster "$o-cs-app" --tasks $task --query 'tasks[0].lastStatus' --output text) -ceq 'STOPPED'
  }
  $done = (aws ecs describe-tasks --region $r --cluster "$o-cs-app" --tasks $task --output json | ConvertFrom-Json).tasks[0]
  $code = $done.containers[0].exitCode
  # 컨테이너가 시작하지 못하면 로그 스트림이 없다. 원인은 stoppedReason에 있다.
  if ($null -eq $code) { throw "컨테이너가 시작하지 못했다: $($done.stoppedReason) $($done.containers[0].reason)" }

  # 한 페이지가 비거나 일부만 찰 수 있다. 같은 토큰이 돌아와야 끝이다.
  $log = @(); $token = $null
  while ($true) {
    $next = $token ? @('--next-token', $token) : @()
    $page = aws logs get-log-events --region $r --log-group-name "/ecs/$o-cs-db-job-$e" `
      --log-stream-name "$Prefix/$Container/$id" --start-from-head @next --output json | ConvertFrom-Json
    $log += @($page.events | Where-Object { $_ } | ForEach-Object { $_.message })
    if ($page.nextForwardToken -ceq $token) { break }
    $token = $page.nextForwardToken
  }
  if ($code -ne 0) { $log | Out-Host; throw "작업이 실패했다(종료 코드 $code)." }
  $log
}

# cs_<env>의 표마다 행 수와 체크섬을 구한다. 줄이 하나라도 빠지면 멈춘다.
function Get-DbVerify([ValidateSet('source', 'restored')] [string] $On) {
  $id = $On -eq 'source' ? $src : $dst
  $override = @{ containerOverrides = @(@{ name = 'db-job'; command = @('verify')
        environment = @(@{ name = 'DB_HOST'; value = (Get-Cluster $id).Endpoint }) }) } | ConvertTo-Json -Depth 6 -Compress
  $log = @(Invoke-Task "$o-cs-db-job-$e" 'db-job' 'job' $override)
  $rows = @($log | Where-Object { $_ -cmatch '^[a-z0-9_]+\|\d+\|([0-9a-f]{32}|-)$' })
  # 마지막 줄은 "표 N개"다. 한글이 깨져 보여도 숫자는 읽을 수 있다.
  $count = ($log.Count -and $log[-1] -match '^\S+ (\d+)\S*$') ? [int] $Matches[1] : -1
  if ($rows.Count -eq 0 -or $rows.Count -ne $count) { throw "대조 값이 온전하지 않다(받은 표 $($rows.Count)개, 작업이 센 표 $count)." }
  $rows
}

function Assert-NoCopyRunning {
  $running = @(aws ecs list-tasks --region $r --cluster "$o-cs-app" --family $copyFamily --query taskArns --output json | ConvertFrom-Json | Where-Object { $_ })
  if ($running) {
    $ids = $running.ForEach({ $_.Split('/')[-1] })
    throw "앞에서 시작한 옮기기 작업이 아직 돈다. 끝난 뒤 다시 한다. 끝나지 않으면 멈춘다: aws ecs stop-task --region $r --cluster $o-cs-app --task $($ids -join ' 또는 ')"
  }
}

# 복원한 클러스터의 DB 하나를 빈 DB로 옮긴다. 덤프 파일은 컨테이너 안에만 있고 작업이 끝나면 사라진다.
function Invoke-DbCopy {
  param(
    [Parameter(Mandatory)] [string] $FromDb,
    [Parameter(Mandatory)] [ValidateSet('source', 'restored')] [string] $To,
    [Parameter(Mandatory)] [string] $ToDb
  )
  Assert-Restored
  Assert-NoCopyRunning
  $drill = $FromDb -ceq 'restore_drill' -and $To -eq 'restored' -and $ToDb -ceq 'restore_drill_out'
  $real = $FromDb -ceq "cs_$e" -and $To -eq 'source' -and $ToDb -ceq "cs_${e}_restored"
  if (-not $drill -and -not $real) { throw "정해 둔 경우가 아니다: $FromDb -> $To/$ToDb" }

  Clear-RestoreState Copied   # 끝까지 지켜본 옮기기만 전환에 쓴다.

  # 오류 원문에는 행 내용이 들어갈 수 있다. 합성 데이터만 있는 시험에서만 보여 준다.
  $script = @'
set -euo pipefail
umask 077
export PATH=/usr/lib/postgresql/17/bin:$PATH
export PGSSLMODE=verify-full PGSSLROOTCERT=/opt/db-job/rds-ca.pem PGCONNECT_TIMEOUT=10
cd /work
fail() { [ "$SHOW_ERROR" != yes ] || cat err; echo "중단: $1"; exit 1; }
PGPASSWORD=$DB_BACKUP_PASSWORD pg_dump -w -Fc --no-owner -h "$FROM_HOST" -U "cs_backup_$DB_ENV" -d "$FROM_DB" -f one.dump 2>err || fail "덤프하지 못했다"
echo "덤프 완료"
PGPASSWORD=$DB_OWNER_PASSWORD pg_restore -w --exit-on-error --single-transaction --no-owner -h "$TO_HOST" -U "cs_owner_$DB_ENV" -d "$TO_DB" one.dump 2>err || fail "넣지 못했다"
echo "넣기 완료"
'@
  $def = aws ecs describe-task-definition --region $r --task-definition "$o-cs-db-job-$e" --query taskDefinition --output json | ConvertFrom-Json
  $job = $def.containerDefinitions[0]
  $vars = [ordered]@{
    DB_ENV = $e; FROM_HOST = (Get-Cluster $dst).Endpoint; FROM_DB = $FromDb
    TO_HOST = (Get-Cluster ($To -eq 'source' ? $src : $dst)).Endpoint; TO_DB = $ToDb; SHOW_ERROR = $drill ? 'yes' : 'no'
  }
  $new = @{
    family = $copyFamily; requiresCompatibilities = @('FARGATE'); networkMode = 'awsvpc'; cpu = '256'; memory = '512'
    executionRoleArn = $def.executionRoleArn; runtimePlatform = $def.runtimePlatform
    tags = @(@{ key = 'Owner'; value = $o }, @{ key = 'Purpose'; value = 'restore' })
    containerDefinitions = @(@{
        name = 'db-copy'; image = $job.image; essential = $true
        entryPoint = @('bash', '-c'); command = @($script.Replace("`r", ''))
        environment = @($vars.GetEnumerator() | ForEach-Object { @{ name = $_.Key; value = $_.Value } })
        secrets = @($job.secrets)
        logConfiguration = @{ logDriver = 'awslogs'; options = @{
            'awslogs-group' = "/ecs/$o-cs-db-job-$e"; 'awslogs-region' = $r; 'awslogs-stream-prefix' = 'restore'
          }
        }
      })
  }
  $file = New-TemporaryFile
  try {
    # CLI가 파일을 다른 인코딩으로 읽어도 깨지지 않게 한글을 \u로 바꾼다.
    $new | ConvertTo-Json -Depth 10 -EscapeHandling EscapeNonAscii | Set-Content -LiteralPath $file -Encoding utf8NoBOM
    $arn = aws ecs register-task-definition --region $r --cli-input-json "file://$($file.FullName)" --query taskDefinition.taskDefinitionArn --output text
  } finally { Remove-Item -LiteralPath $file }
  Invoke-Task $arn 'db-copy' 'restore'
  if ($real) { Set-RestoreState Copied $ToDb }
  Mark "옮기기 완료: $FromDb -> $ToDb"
}

# ---------------------------------------------------------------------------
# 복원 클러스터 만들기와 지우기
# ---------------------------------------------------------------------------

function New-RestoredCluster {
  Assert-Restored
  try { Initialize-RestoredCluster } catch {
    if (Get-ClusterStatus $dst) {
      Write-Warning "$dst 가 남아 있고 요금이 나간다. 원인을 고쳐 New-RestoredCluster를 다시 실행하거나, 오늘 안에 Remove-RestoredCluster로 지운다."
    }
    throw
  }
}

function Initialize-RestoredCluster {
  $t = Get-RestoreState T
  [void] (Get-RestoreState Before)
  if (Get-ClusterStatus $dst) {
    if ((Get-RestoreState RestoredT -Optional) -cne $t) { throw "$dst 를 되돌린 시각이 지금 정한 시각($t)과 다르거나 기록이 없다. Remove-RestoredCluster로 지우고 다시 한다." }
    Mark "이미 있는 $dst 를 이어서 준비한다"
  } else {
    $s = Get-Cluster $src
    $at = [DateTimeOffset]::Parse($t)
    if ($at -lt [DateTimeOffset] $s.EarliestRestorableTime -or $at -ge [DateTimeOffset] $s.LatestRestorableTime) { throw "복구할 수 있는 시각이 아니다: $t" }

    # 출력을 json으로 받아야 모든 페이지가 합쳐진다. 값이 비어 있으면 API가 알려 주지 않는 것이므로, 실제 값은 접속한 뒤 다시 본다.
    $params = (aws rds describe-db-cluster-parameters --region $r --db-cluster-parameter-group-name default.aurora-postgresql17 --output json | ConvertFrom-Json).Parameters
    if (($params | Where-Object ParameterName -ceq 'shared_preload_libraries').ParameterValue -match 'pg_cron') { throw '기본 파라미터 그룹에 pg_cron이 있다.' }

    # 정리에 쓸 옵션을 이 CLI가 아는지 과금 전에 본다. --generate-cli-skeleton output은 입력만 검사하고 요청을 보내지 않는다.
    aws rds delete-db-instance --db-instance-identifier "$dst-writer" --generate-cli-skeleton output | Out-Null
    aws rds delete-db-cluster --db-cluster-identifier $dst --skip-final-snapshot --delete-automated-backups --generate-cli-skeleton output | Out-Null

    Clear-RestoreState Good, Copied, RestoredSecret
    Set-RestoreState RestoredT $t
    Mark '복원 시작. 지금부터 과금된다'
    aws rds restore-db-cluster-to-point-in-time --region $r `
      --source-db-cluster-identifier $src --db-cluster-identifier $dst `
      --restore-type full-copy --restore-to-time $t `
      --db-subnet-group-name $s.DBSubnetGroup --vpc-security-group-ids $s.VpcSecurityGroups[0].VpcSecurityGroupId `
      --db-cluster-parameter-group-name default.aurora-postgresql17 `
      --serverless-v2-scaling-configuration 'MinCapacity=0.5,MaxCapacity=2' `
      --backup-retention-period 1 --no-deletion-protection --copy-tags-to-snapshot `
      --engine-lifecycle-support open-source-rds-extended-support-disabled `
      --tags "Key=Owner,Value=$o" 'Key=Purpose,Value=restore' --query DBCluster.Status --output text | Out-Null
  }

  $broken = 'fail|incompatible|inaccessible|deleting|stopp'
  Wait-Until '클러스터 만들기' 120 {
    $status = Get-ClusterStatus $dst
    if ($status -match $broken) { throw "클러스터 상태가 $status 다." }
    $status -ceq 'available'
  }
  Mark '클러스터 사용 가능'
  Assert-RestoredSettings   # 인스턴스가 없으면 DB가 뜨지 않는다. pg_cron이 돌 수 있는 설정이면 여기서 멈춘다.

  if (-not (Get-RestoredInstance)) {
    aws rds create-db-instance --region $r --db-instance-identifier "$dst-writer" --db-cluster-identifier $dst `
      --db-instance-class db.serverless --engine aurora-postgresql `
      --no-publicly-accessible --no-auto-minor-version-upgrade --no-enable-performance-insights --monitoring-interval 0 `
      --tags "Key=Owner,Value=$o" 'Key=Purpose,Value=restore' --query DBInstance.DBInstanceStatus --output text | Out-Null
  }
  Wait-Until '인스턴스 만들기' 120 {
    $status = (Get-RestoredInstance).DBInstanceStatus
    if ($status -match $broken) { throw "인스턴스 상태가 $status 다." }
    $status -ceq 'available'
  }
  Mark '인스턴스 사용 가능'

  $asked = @{}
  Wait-Until 'Data API와 마스터 시크릿' 30 {
    $d = Get-Cluster $dst
    Assert-OwnSecret $d
    if (-not $d.HttpEndpointEnabled -and -not $asked.Api) {
      aws rds enable-http-endpoint --region $r --resource-arn $d.DBClusterArn --query HttpEndpointEnabled | Out-Null
      $asked.Api = $true
    }
    if (-not $d.MasterUserSecret -and $d.Status -ceq 'available' -and -not $asked.Secret) {
      aws rds modify-db-cluster --region $r --db-cluster-identifier $dst --manage-master-user-password --apply-immediately --query DBCluster.Status --output text | Out-Null
      $asked.Secret = $true
    }
    $d.HttpEndpointEnabled -and $d.Status -ceq 'available' -and $d.MasterUserSecret.SecretStatus -ceq 'active'
  }

  # Data API는 scram-sha-256만 받는다. 접속되는지부터 본다.
  $encryption = (Invoke-Sql restored postgres "SELECT current_setting('password_encryption') AS v").v
  Mark "Data API 접속 확인(password_encryption $encryption)"
  Assert-CronStopped

  # 태그를 달지 못해도 복원에는 지장이 없다.
  try {
    aws secretsmanager tag-resource --region $r --secret-id (Get-Cluster $dst).MasterUserSecret.SecretArn --tags "Key=Owner,Value=$o" 'Key=Purpose,Value=restore'
  } catch { Write-Warning '마스터 시크릿에 Owner 태그를 달지 못했다. 기록해 둔다.' }
  Mark '복원한 클러스터 준비 완료'
}

function Assert-RestoredSettings {
  $s = Get-Cluster $src; $d = Get-Cluster $dst
  $bad = @(
    if ($d.DBClusterParameterGroup -cne 'default.aurora-postgresql17') { "파라미터 그룹 $($d.DBClusterParameterGroup)" }
    if ($d.EngineVersion -cne $s.EngineVersion) { "엔진 버전 $($d.EngineVersion)" }
    if (-not $d.StorageEncrypted -or $d.KmsKeyId -cne $s.KmsKeyId) { '암호화 키' }
    if ($d.DBSubnetGroup -cne $s.DBSubnetGroup) { '서브넷 그룹' }
    if (@($d.VpcSecurityGroups).Count -ne 1 -or $d.VpcSecurityGroups[0].VpcSecurityGroupId -cne $s.VpcSecurityGroups[0].VpcSecurityGroupId) { '보안 그룹' }
    if ($d.ServerlessV2ScalingConfiguration.MinCapacity -ne 0.5 -or $d.ServerlessV2ScalingConfiguration.MaxCapacity -ne 2) { '용량 범위' }
    if ($d.BackupRetentionPeriod -ne 1) { '백업 보존 기간' }
    if ($d.DeletionProtection) { '삭제 보호' }
    if (-not ($d.TagList | Where-Object { $_.Key -ceq 'Owner' -and $_.Value -ceq $o })) { 'Owner 태그' }
  )
  if ($bad) { throw "설정이 다르다: $($bad -join ', ')" }
  Mark "설정 확인. 엔진 $($d.EngineVersion), Data API $([bool] $d.HttpEndpointEnabled), 마스터 시크릿 $([bool] $d.MasterUserSecret)"
}

function Assert-CronStopped {
  $t = Get-RestoreState RestoredT
  $lib = (Invoke-Sql restored postgres "SELECT current_setting('shared_preload_libraries') AS v").v
  $run = (Invoke-Sql restored postgres "SELECT count(*)::int AS n FROM pg_stat_activity WHERE backend_type ILIKE '%cron%'").n
  $has = (Invoke-Sql restored postgres "SELECT to_regclass('cron.job_run_details') IS NOT NULL AS v").v
  $ran = $has ? (Invoke-Sql restored postgres "SELECT count(*)::int AS n FROM cron.job_run_details WHERE start_time > '$t'").n : 0
  if ($lib -match 'pg_cron' -or $run -ne 0 -or $ran -ne 0) {
    throw "pg_cron이 돌 수 있다(라이브러리 $lib, 프로세스 $run, 복원 뒤 실행 $ran). 이 클러스터의 데이터는 쓰지 않는다. 지우고 다시 복원한다."
  }
  Mark "pg_cron 멈춤 확인(라이브러리 $lib)"
}

# 되돌릴 시각 뒤에 비밀번호를 바꿨으면 지금 시크릿으로 접속할 수 없다. 복원한 클러스터의 비밀번호만 지금 시크릿에 맞춘다.
# 비밀번호가 aws 명령 인수로 넘어가 실행하는 동안 이 PC의 프로세스 목록에 보일 수 있다(set-password.ps1과 같다). 공용 PC에서는 하지 않는다.
function Sync-RestoredPassword {
  foreach ($kind in 'owner', 'backup') {
    $role = "cs_${kind}_$e"
    # 역할이 없으면 ALTER ROLE이 실패하고 그 문장이 비밀번호째 DB 로그에 남을 수 있다. 먼저 본다.
    if ((Invoke-Sql restored postgres "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '$role'").n -ne 1) { throw "정한 시각에는 $role 이 없다." }
    try {
      $pw = (aws secretsmanager get-secret-value --region $r --secret-id $secrets."$kind-$e" --query SecretString --output text | ConvertFrom-Json).password
      if ($pw -cnotmatch '^[A-Za-z0-9]{40}\z') { throw "$kind 시크릿이 set-password.ps1이 만든 형식이 아니다." }
      Invoke-Sql restored postgres "ALTER ROLE $role PASSWORD '$pw'"
    } finally { Remove-Variable pw -ErrorAction Ignore }
    Mark "복원한 클러스터의 비밀번호를 맞췄다: $role"
  }
}

# Remove-RestoredCluster가 먼저 부른다. 시크릿을 함께 써서 클러스터를 지울 수 없을 때는 이것만 쓴다. 클러스터와 데이터는 남고 ACU 요금이 멈춘다.
function Remove-RestoredInstance {
  Assert-Restored
  foreach ($i in Get-RestoredInstance) {
    if (-not $i.DBInstanceIdentifier.StartsWith("$dst-")) { throw "이 절차로 만든 인스턴스가 아니다: $($i.DBInstanceIdentifier)" }
    if ($i.DBInstanceStatus -cne 'deleting') {
      aws rds delete-db-instance --region $r --db-instance-identifier $i.DBInstanceIdentifier --query DBInstance.DBInstanceStatus --output text | Out-Null
    }
  }
  Wait-Until '인스턴스 삭제' 60 { -not (Get-RestoredInstance) }
  Mark '인스턴스 삭제 완료. 클러스터의 저장 요금은 계속 나간다'
}

function Remove-RestoredCluster {
  Assert-Restored
  Assert-NoCopyRunning
  $status = Get-ClusterStatus $dst
  if ($status -and $status -cne 'deleting') {
    $d = Get-Cluster $dst
    if (-not ($d.TagList | Where-Object { $_.Key -ceq 'Purpose' -and $_.Value -ceq 'restore' })) { throw "이 절차로 만든 클러스터가 아니다: $dst" }
    Assert-OwnSecret $d
    if ($d.MasterUserSecret) { Set-RestoreState RestoredSecret $d.MasterUserSecret.SecretArn }
    # 한 번에 지우는 --delete-db-instances는 CLI 2.38.1에 없다(2026-12-28). 인스턴스를 먼저 지운다.
    if (Get-RestoredInstance) { Remove-RestoredInstance }
    aws rds delete-db-cluster --region $r --db-cluster-identifier $dst --skip-final-snapshot --delete-automated-backups --query DBCluster.Status --output text | Out-Null
    Mark "클러스터 삭제 시작: $dst"
  }
  Wait-Until '클러스터 삭제' 60 { -not (Get-ClusterStatus $dst) }

  $defs = @(aws ecs list-task-definitions --region $r --family-prefix $copyFamily --query taskDefinitionArns --output json | ConvertFrom-Json | Where-Object { $_ })
  foreach ($arn in $defs) {
    aws ecs deregister-task-definition --region $r --task-definition $arn --query taskDefinition.status --output text | Out-Null
    aws ecs delete-task-definitions --region $r --task-definitions $arn --query 'taskDefinitions[].status' --output text | Out-Null
  }
  Mark "클러스터 삭제 완료. 작업 정의 $($defs.Count)개 삭제"
}

# 읽기만 한다.
function Assert-NothingLeft {
  $before = Get-RestoreState Before
  $secret = Get-RestoreState RestoredSecret -Optional
  $left = @(
    aws rds describe-db-clusters --region $r --query "DBClusters[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterIdentifier" --output text
    aws rds describe-db-instances --region $r --query "DBInstances[?starts_with(DBInstanceIdentifier, '$o-restore-')].DBInstanceIdentifier" --output text
    aws rds describe-db-cluster-snapshots --region $r --query "DBClusterSnapshots[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterSnapshotIdentifier" --output text
    aws rds describe-db-cluster-automated-backups --region $r --query "DBClusterAutomatedBackups[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterIdentifier" --output text
    aws ecs list-task-definitions --region $r --family-prefix $copyFamily --query 'taskDefinitionArns[]' --output text
    if ($secret) { aws secretsmanager list-secrets --region $r --query "SecretList[?ARN=='$secret'].Name" --output text }
    (Invoke-Sql source postgres "SELECT datname FROM pg_database WHERE datname LIKE 'restore\_drill%'" -AllowSource).datname
  ) | Where-Object { $_ -and $_ -ne 'None' }
  if ($left) { throw "남은 것: $($left -join ', '). 방금 지웠으면 몇 분 뒤 다시 본다." }
  if (-not $secret) { Write-Warning '복원한 클러스터의 시크릿 이름이 기록돼 있지 않다. Secrets Manager 콘솔에서 Purpose=restore 태그를 찾아본다.' }
  if ((Get-SourceState) -cne $before) { throw '원래 클러스터의 설정이 달라졌다. 저장한 값(Get-RestoreState Before)과 비교한다.' }
  Mark '남은 리소스 없음. 원래 클러스터 설정 그대로'

  # 시작할 때부터 예약이 없었으면 알리기만 한다. 있었는데 꺼져 있거나 없어졌으면 대화가 지워지지 않고 쌓인다.
  $purge = Get-PurgeState
  if ($purge -eq '없음' -and (Get-RestoreState Purge) -eq '없음') { Write-Warning '정리 예약이 시작할 때부터 없었다. 만들기 전에는 7일 지난 대화가 지워지지 않는다.' }
  elseif ($purge -ne '켜짐') { throw "리소스는 다 지웠지만 정리 예약이 ${purge}이다. 꺼짐이면 Set-PurgeSchedule -Active `$true로 켜고, 없음이면 02_purge_schedule.sql을 다시 적용한다." }
  if (Get-RestoreState AppCount -Optional) { throw '리소스는 다 지웠지만 앱을 다시 켠 기록이 없다. Start-App을 실행한다.' }

  Remove-Item -LiteralPath (Join-Path $stateDir 'state.xml')   # 끝난 일의 값을 다음에 쓰지 않게 한다. log.txt는 남긴다.
  Set-RestoreState Environment $e   # 이 창에서 같은 날짜로 다시 시작해도 새 창에서 불러올 수 있게 한다.
  Mark '모두 끝났다'
}

# ---------------------------------------------------------------------------
# 실제 손상 때만 쓰는 것
# ---------------------------------------------------------------------------

function Get-AppService {
  (aws ecs describe-services --region $r --cluster "$o-cs-app" --services "$o-cs-app-$e" --output json | ConvertFrom-Json).services[0]
}

function Stop-App {
  $count = (Get-AppService).desiredCount
  if ($count -gt 0) { Set-RestoreState AppCount $count }   # 다시 실행했을 때 0으로 덮지 않는다.
  aws ecs update-service --region $r --cluster "$o-cs-app" --service "$o-cs-app-$e" --desired-count 0 --query service.desiredCount | Out-Null
  Wait-Until '앱 멈추기' 20 { (Get-AppService).runningCount -eq 0 }
  Mark "앱을 멈췄다. 원래 대수: $(Get-RestoreState AppCount -Optional)"
}

function Start-App {
  $count = Get-RestoreState AppCount
  aws ecs update-service --region $r --cluster "$o-cs-app" --service "$o-cs-app-$e" --desired-count $count --query service.desiredCount | Out-Null
  Wait-Until '앱 켜기' 20 { (Get-AppService).runningCount -eq $count }
  Clear-RestoreState AppCount
  Mark "앱을 켰다: ${count}대"
}

# 원래 클러스터의 만료 대화 정리 예약을 끄거나 켠다.
# Aurora에서 cron.alter_job은 rdsadmin만 실행할 수 있어 cron.job을 직접 고친다. 바뀐 행이 하나가 아니면 통째로 취소된다.
function Set-PurgeSchedule([Parameter(Mandatory)] [bool] $Active) {
  if ((Get-PurgeState) -eq '없음') { throw "정리 예약이 없다: agent-purge-expired-$e" }
  $sql = 'DO $do$ DECLARE n int; BEGIN UPDATE cron.job SET active = {0} WHERE jobname = ''agent-purge-expired-{1}''; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION ''updated % rows'', n; END IF; END $do$'
  Invoke-Sql source postgres ($sql -f ($Active ? 'true' : 'false'), $e) -AllowSource
  $now = Get-PurgeState
  if ($now -ne ($Active ? '켜짐' : '꺼짐')) { throw "정리 예약이 바뀌지 않았다. 지금: $now" }
  Mark "정리 예약: $now"
}

# 손상된 DB와 복원한 DB의 이름을 맞바꾼다. 중간에 멈췄으면 다시 실행해 이어서 한다.
function Switch-RestoredDb {
  $good = @(Get-RestoreState Good)   # 이름을 바꾸기 전에 비교할 값이 있는지 먼저 본다.
  $live = "cs_$e"; $new = "cs_${e}_restored"; $damaged = "cs_${e}_damaged"
  if ((Get-RestoreState Copied -Optional) -cne $new) { throw "$new 로 옮기기가 끝난 기록이 없다. 새 DB를 지우고 옮기기부터 다시 한다." }
  Assert-NoCopyRunning
  $names = @((Invoke-Sql source postgres "SELECT datname FROM pg_database WHERE datname IN ('$live', '$new', '$damaged')" -AllowSource).datname)
  $open = (Invoke-Sql source postgres "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname IN ('$live', '$new')" -AllowSource).n
  if ($new -cin $names) {
    if ($live -cin $names -and $damaged -cin $names) { throw "지난번 $damaged 가 남아 있다. 지울지 사람이 정한다." }
    if ($open -ne 0) { throw "아직 접속이 ${open}개 있다. 앱이 멈췄는지 보고 몇 분 뒤 다시 한다." }
    if ($live -cin $names) { Invoke-Sql source postgres "ALTER DATABASE $live RENAME TO $damaged" -AllowSource }
    Invoke-Sql source postgres "ALTER DATABASE $new RENAME TO $live" -AllowSource
  } elseif ($live -cnotin $names -or $damaged -cnotin $names) { throw "바꿀 DB가 없다. 지금 있는 것: $($names -join ', ')" }
  $now = @(Get-DbVerify source)
  if (Compare-Object $good $now -CaseSensitive) { throw '복원한 값과 다르다. 앱을 켜지 않는다.' }
  Mark "전환 확인: 표 $($now.Count)개가 복원한 값과 같다"
}

# ---------------------------------------------------------------------------
# 불러올 때 하는 검사 (읽기 전용)
# ---------------------------------------------------------------------------

# pip로 깔린 aws.cmd는 따옴표가 든 인수를 깨뜨린다(set-password.ps1과 같은 까닭).
if ((Get-Command aws -CommandType Application | Select-Object -First 1).Source -notmatch '\.exe$') { throw 'AWS CLI v2 설치본(aws.exe)이 필요하다.' }
Assert-Restored
$infra = Split-Path $PSScriptRoot
$cluster = terraform "-chdir=$infra/nrag-aurora" output -raw cluster_arn
$masterInState = terraform "-chdir=$infra/nrag-aurora" output -raw master_secret_arn
$secrets = terraform "-chdir=$infra/nrag-aurora" output -json app_db_user_secret_arns | ConvertFrom-Json
$net = terraform "-chdir=$infra/db-job" output -raw network_configuration
$live = Get-Cluster $src
if ($live.DBClusterArn -cne $cluster) { throw "지금 로그인한 계정의 $src 가 Terraform 출력과 다르다." }
$master = $live.MasterUserSecret.SecretArn
if (-not $master -or -not $net -or -not $secrets."owner-$e" -or -not $secrets."backup-$e") { throw '시크릿이나 네트워크 값을 읽지 못했다.' }
[void] (New-Item -ItemType Directory -Force -Path $stateDir)
Set-RestoreState Environment $e
Mark "준비: 환경 $e, 복원용 이름 $dst"
"저장된 값: $(((Read-RestoreState).Keys | Sort-Object) -join ', ')"
