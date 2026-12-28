# Aurora 복원

**아직 실행하지 않은 절차다(MEG-366).** 명령은 AWS 공식 문서로 확인했고 실제 AWS에서는 돌려 보지 않았다. 복원은 사람이 비용을 승인한 뒤에 한다. AI는 실행하지 않는다.

| 상황 | 따를 절 |
|---|---|
| 복원 시험을 한다 | 1절 → 2절 → 3절 → 5절 |
| 실제로 데이터가 손상됐다 | 1절 → 4절 |
| 복원한 클러스터를 지운다 | 5절 |
| `db-backup.yml`을 꺼도 되는지 본다 | 7절 |

**원리:** 시점 복구는 클러스터 전체를 **새 클러스터**로 만든다. DB 하나만 골라 복원할 수는 없다. 그래서 새 클러스터를 만들고, 필요한 DB 하나만 덤프해 옮긴 뒤, 새 클러스터를 지운다. 설계는 MEG-327 "Aurora 이전 설계 보고서 v1" 4.5절이다.

## 1. 시작하기 전에

### 원래 클러스터를 지키는 방법

| 명령 | 원래 클러스터가 바뀌지 않는 까닭 |
|---|---|
| `restore-db-cluster-to-point-in-time` | 원래 클러스터는 읽을 대상(`--source-…`)으로만 들어간다. 결과는 항상 새 클러스터다 |
| `create-db-instance`, `modify-db-cluster`, `enable-http-endpoint`, 삭제 명령 | 이름을 `$dst`로만 준다. 바로 앞의 `Assert-Restored`가 `<owner>-restore-<날짜>` 꼴이 아니면 멈춘다 |
| SQL | `Invoke-Sql`은 원래 클러스터의 시험용 DB(`restore_drill`) 밖으로 보내는 SQL을 거부한다. 다른 DB로 보내려면 `-AllowSource`를 직접 붙여야 한다 |
| 덤프 | 복원한 클러스터에서만 읽는다. 읽기 전용 역할 `cs_backup_<env>`를 쓴다 |

복원 전에 원래 클러스터의 설정을 저장하고, 끝난 뒤 같은지 비교한다.

시험에서 원래 클러스터에 남는 변화는 하나다. **임시 DB `restore_drill`을 만들고 끝나면 지운다.** 시점 복구를 확인하려면 원래 클러스터에 시험 행이 있어야 하기 때문이다. 기존 DB와 클러스터 설정은 건드리지 않는다.

### 복원 때 이어지는 설정

2026-12-28에 공식 문서로 확인했다. "미확인"은 문서에서 분명한 답을 찾지 못한 항목이다. 이런 항목은 2절에서 조회한 뒤 다르면 맞춘다.

| 설정 | 복원하면 | 이 절차에서 하는 일 |
|---|---|---|
| 인스턴스 | **생기지 않는다.** CLI로 복원하면 따로 만들어야 한다 ([시점 복구][pitr]) | 2.3에서 writer 한 대를 만든다 |
| 클러스터 파라미터 그룹 | **이어지지 않는다.** 정하지 않으면 기본 그룹이 붙는다 ([시점 복구][pitr], [CLI][cli]) | 기본 그룹을 일부러 쓴다. 여기에는 `pg_cron` 설정이 없다 |
| 보안 그룹 | **이어지지 않는다.** 기본 보안 그룹이 붙는다 ([CLI][cli]) | 원래 클러스터의 보안 그룹을 지정한다. DB 작업의 5432 규칙이 이 그룹만 허용한다 |
| 서브넷 그룹 | CLI 문서는 원래와 같은 구성으로 만든다고만 적었다. 생략했을 때의 값은 미확인 ([CLI][cli]) | 원래 서브넷 그룹을 지정한다 |
| Serverless v2 용량 | 생략했을 때의 값은 미확인. 지정할 수 있다 ([CLI][cli]) | 0.5~2 ACU를 지정한다 |
| 저장 암호화 | 이어진다. 키를 정하지 않으면 원래 KMS 키를 쓴다 ([CLI][cli]) | 정하지 않고 조회로 확인한다 |
| 엔진 버전 | 미확인. 이 명령에는 버전을 정하는 옵션이 없다 ([CLI][cli]) | 원래 버전과 같은지 조회한다. 다르면 멈춘다 |
| Data API | 미확인. 이 명령에는 켜는 옵션이 없다 ([CLI][cli]). 이미 있는 클러스터에는 따로 켤 수 있다 ([Data API 켜기][dataapi]) | 꺼져 있으면 2.4에서 켠다 |
| 삭제 보호 | **이어지지 않는다.** 정하지 않으면 꺼진다 ([CLI][cli]) | 끈 채로 둔다. 곧 지울 클러스터다 |
| 관리형 마스터 비밀번호 | 미확인. 이 명령에는 관련 옵션이 없고, `modify-db-cluster`로 켤 수 있다 ([비밀번호 관리][secret]) | 시크릿이 없으면 2.4에서 켠다. **원래 클러스터와 같은 시크릿이 보이면 멈춘다** |
| 백업 보존 기간 | 이어진다 ([백업 개요][backup]) | 1일로 줄인다. 1일이면 자동 백업 요금이 없다 ([백업 요금][backupcost]) |
| 연장 지원 | 정하지 않으면 유료 연장 지원에 등록된다 ([CLI][cli]) | 등록하지 않는 값을 지정한다 |
| 태그 | 정하지 않으면 원래 태그가 붙고, 정하면 정한 태그만 붙는다 ([시점 복구][pitr]) | `Owner`와 `Purpose`를 지정한다 |

DB 역할과 비밀번호는 DB 안에 저장되므로 정한 시각의 값으로 돌아간다. 그 뒤에 `set-password.ps1`로 바꾼 비밀번호는 복원한 클러스터에서 통하지 않는다.

### `pg_cron`이 데이터를 지우지 않게 하는 방법

복원한 `postgres` DB에는 `agent-purge-expired-<env>` 예약도 들어 있다. 이 예약이 돌면 **복원한 대화 가운데 7일 지난 것이 지워진다.**

- `pg_cron`은 `shared_preload_libraries`에 있어야 백그라운드 작업이 시작된다([pg_cron][pgcron]). 기본 파라미터 그룹으로 복원하면 이 목록에 `pg_cron`이 없어 예약이 돌지 않는다.
- 기본값은 추측하지 않는다. 복원 전에 엔진 기본값을 조회하고(3.1), 복원한 뒤 실제 값과 실행 기록을 확인한다(2.5).
- **원래 파라미터 그룹(`<owner>-nrag-aurora-pg17`)을 붙이지 않는다.** 붙이면 첫 시작부터 예약이 돈다.
- 예약은 자기 클러스터 안에서만 돈다. 혹시 돌더라도 원래 클러스터의 데이터는 지우지 않는다.

### 준비 블록

PowerShell 7.4 이상에서 **새 창**을 열고 저장소 루트에서 실행한다. AWS CLI v2 설치본(`aws.exe`)이 필요하다. 출력에는 계정 ID가 있으므로 이슈나 PR에 옮기지 않는다.

- `<owner>`는 `infra/nrag-aurora/terraform.tfvars`의 `owner`, `<yyyymmdd>`는 시작한 날짜다. 날짜가 바뀌어도 같은 값을 쓴다.
- 실제 손상을 복구할 때는 `$e`를 손상된 환경으로 바꾼다.
- 창을 닫았으면 이 블록을 다시 실행하고, 적어 둔 `$t`와 `$before`를 다시 넣는다.
- 블록은 통째로 붙여 넣는다. `. { }`로 묶여 있어 중간에 실패하면 나머지가 실행되지 않는다.

```powershell
. {
  $ErrorActionPreference = 'Stop'
  $PSNativeCommandUseErrorActionPreference = $true   # aws가 실패하면 그 자리에서 멈춘다
  $env:AWS_PAGER = ''
  $r   = 'ap-northeast-2'
  $o   = '<owner>'
  $e   = 'stg'
  $src = "$o-nrag-aurora"            # 원래 클러스터. 읽기만 한다
  $dst = "$o-restore-<yyyymmdd>"     # 새로 만들 클러스터

  $cluster = terraform -chdir=infra/nrag-aurora output -raw cluster_arn
  $master  = terraform -chdir=infra/nrag-aurora output -raw master_secret_arn
  $secrets = terraform -chdir=infra/nrag-aurora output -json app_db_user_secret_arns | ConvertFrom-Json
  $net     = terraform -chdir=infra/db-job output -raw network_configuration

  function Mark([string] $Name) { '{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $Name }

  function Assert-Restored {
    if ($o -cnotmatch '^[a-z][a-z0-9-]*\z') { throw '$o에 owner를 넣는다.' }
    if ($dst -cnotmatch "^$([regex]::Escape($o))-restore-\d{8}\z") { throw "복원용 이름이 아니다: $dst" }
  }

  function Get-Cluster([string] $Id) {
    (aws rds describe-db-clusters --region $r --db-cluster-identifier $Id --output json | ConvertFrom-Json).DBClusters[0]
  }

  # 비교할 설정만 뽑는다. 복구 가능 시각처럼 저절로 바뀌는 값은 뺀다.
  function Get-SourceState {
    Get-Cluster $src | Select-Object DBClusterArn, Endpoint, EngineVersion, DBClusterParameterGroup, DBSubnetGroup,
      VpcSecurityGroups, ServerlessV2ScalingConfiguration, BackupRetentionPeriod, DeletionProtection, HttpEndpointEnabled,
      KmsKeyId, @{ n = 'Secret'; e = { $_.MasterUserSecret.SecretArn } }, DBClusterMembers | ConvertTo-Json -Depth 6 -Compress
  }

  function Invoke-Sql([string] $On, [string] $Secret, [string] $Db, [string] $Sql, [switch] $AllowSource) {
    if ($On -ceq $cluster -and $Db -cne 'restore_drill' -and -not $AllowSource) { throw "원래 클러스터의 $Db 에는 보내지 않는다." }
    $out = aws rds-data execute-statement --region $r --resource-arn $On --secret-arn $Secret --database $Db `
      --sql $Sql --format-records-as JSON --output json | ConvertFrom-Json
    if ($out.formattedRecords) { $out.formattedRecords | ConvertFrom-Json }
  }

  # 작업 하나를 실행하고 로그를 돌려준다. 종료 코드가 0이 아니면 멈춘다.
  function Invoke-Task([string] $Family, [string] $Container, [string] $Prefix, [string] $Overrides = '{}') {
    $task = aws ecs run-task --region $r --cluster "$o-cs-app" --launch-type FARGATE --task-definition $Family `
      --network-configuration $net --overrides $Overrides --tags "key=Owner,value=$o" --query 'tasks[0].taskArn' --output text
    if ($task -notmatch '^arn:') { throw '작업을 시작하지 못했다.' }
    aws ecs wait tasks-stopped --region $r --cluster "$o-cs-app" --tasks $task   # 최대 10분
    $log = aws logs get-log-events --region $r --log-group-name "/ecs/$o-cs-db-job-$e" `
      --log-stream-name "$Prefix/$Container/$($task.Split('/')[-1])" --start-from-head --query 'events[].message' --output json | ConvertFrom-Json
    $code = aws ecs describe-tasks --region $r --cluster "$o-cs-app" --tasks $task --query 'tasks[0].containers[0].exitCode' --output text
    $log
    if ($code -ne '0') { $log | Out-Host; throw "작업이 실패했다(종료 코드 $code)." }
  }

  Assert-Restored
  Mark "준비 완료: $dst"
}
```

- **정상:** 마지막 줄에 `준비 완료: <owner>-restore-<날짜>`가 나온다.
- **멈출 조건:** `terraform output`이 실패한다. `infra/db-job`을 아직 적용하지 않았으면 여기서 멈추므로 먼저 `infra/README.md` "일회성 DB 작업"을 끝낸다.

## 2. 새 클러스터로 복원한다 (공통)

시험(3절)과 실제 복구(4절)가 함께 쓴다. 시작할 때 `$t`(되돌릴 시각, UTC)와 `$before`(원래 클러스터의 설정)가 정해져 있어야 한다. **2.1부터 과금된다.**

### 2.1 클러스터를 만든다

```powershell
. {
  Assert-Restored
  if ($t -cnotmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\z') { throw '$t는 2026-12-30T05:10:00Z 꼴의 UTC 시각이다.' }
  $s  = Get-Cluster $src
  $at = [DateTimeOffset]::Parse($t)
  if ($at -lt [DateTimeOffset]$s.EarliestRestorableTime -or $at -ge [DateTimeOffset]$s.LatestRestorableTime) { throw '복구할 수 있는 시각이 아니다.' }
  Mark '복원 시작'
  aws rds restore-db-cluster-to-point-in-time --region $r `
    --source-db-cluster-identifier $src --db-cluster-identifier $dst `
    --restore-type full-copy --restore-to-time $t `
    --db-subnet-group-name $s.DBSubnetGroup --vpc-security-group-ids $s.VpcSecurityGroups[0].VpcSecurityGroupId `
    --db-cluster-parameter-group-name default.aurora-postgresql17 `
    --serverless-v2-scaling-configuration 'MinCapacity=0.5,MaxCapacity=2' `
    --backup-retention-period 1 --no-deletion-protection --copy-tags-to-snapshot `
    --engine-lifecycle-support open-source-rds-extended-support-disabled `
    --tags "Key=Owner,Value=$o" 'Key=Purpose,Value=restore' --query DBCluster.Status --output text
  aws rds wait db-cluster-available --region $r --db-cluster-identifier $dst
  Mark '클러스터 사용 가능'
}
```

- **정상:** `creating`이 나오고, 기다린 뒤 `클러스터 사용 가능`이 나온다.
- **기다리다 시간 초과로 끝나면** 실패가 아닐 수 있다. `(Get-Cluster $dst).Status`가 `creating`이면 `aws rds wait …` 줄만 다시 실행한다. **복원 명령은 다시 실행하지 않는다.**
- **`DBClusterParameterGroupNotFound`가 나오면** 이 계정에 기본 그룹이 아직 없는 것이다. `--db-cluster-parameter-group-name` 줄을 빼고 다시 실행한다. 생략하면 기본 그룹이 붙는다([CLI][cli]).
- **멈출 조건:** 상태가 `creating`이나 `available`이 아니다. 5절로 정리한다.

### 2.2 설정을 확인한다 (인스턴스를 만들기 전)

인스턴스가 없으면 DB가 뜨지 않아 `pg_cron`도 돌지 않는다. 그래서 파라미터 그룹은 이때 확인한다.

```powershell
. {
  $s = Get-Cluster $src; $d = Get-Cluster $dst
  $bad = @(
    if ($d.DBClusterParameterGroup -cne 'default.aurora-postgresql17') { "파라미터 그룹: $($d.DBClusterParameterGroup)" }
    if ($d.EngineVersion -cne $s.EngineVersion) { "엔진 버전: $($d.EngineVersion)" }
    if (-not $d.StorageEncrypted -or $d.KmsKeyId -cne $s.KmsKeyId) { '암호화 키' }
    if ($d.DBSubnetGroup -cne $s.DBSubnetGroup) { '서브넷 그룹' }
    if (@($d.VpcSecurityGroups).Count -ne 1 -or $d.VpcSecurityGroups[0].VpcSecurityGroupId -cne $s.VpcSecurityGroups[0].VpcSecurityGroupId) { '보안 그룹' }
    if ($d.ServerlessV2ScalingConfiguration.MinCapacity -ne 0.5 -or $d.ServerlessV2ScalingConfiguration.MaxCapacity -ne 2) { '용량 범위' }
    if ($d.BackupRetentionPeriod -ne 1) { '백업 보존 기간' }
    if ($d.DeletionProtection) { '삭제 보호' }
    if (-not ($d.TagList | Where-Object { $_.Key -ceq 'Owner' -and $_.Value -ceq $o })) { 'Owner 태그' }
  )
  if ($bad) { throw "다른 설정: $($bad -join ', ')" }
  "설정 확인 완료. 이어졌는지 기록: Data API $($d.HttpEndpointEnabled), 마스터 시크릿 $([bool]$d.MasterUserSecret)"
}
```

- **정상:** `설정 확인 완료`가 나온다. 뒤의 두 값은 1절 표의 "미확인"을 채우는 데 쓰므로 6절 표에 적는다.
- **멈출 조건:** `다른 설정`이 나온다. 특히 파라미터 그룹이 다르면 인스턴스를 만들지 않는다.

### 2.3 인스턴스를 만든다

```powershell
. {
  Assert-Restored
  aws rds create-db-instance --region $r --db-instance-identifier "$dst-writer" --db-cluster-identifier $dst `
    --db-instance-class db.serverless --engine aurora-postgresql `
    --no-publicly-accessible --no-auto-minor-version-upgrade --no-enable-performance-insights --monitoring-interval 0 `
    --tags "Key=Owner,Value=$o" 'Key=Purpose,Value=restore' --query DBInstance.DBInstanceStatus --output text
  aws rds wait db-instance-available --region $r --db-instance-identifier "$dst-writer"
  Mark '인스턴스 사용 가능'
}
```

- **정상:** `creating` 다음에 `인스턴스 사용 가능`이 나온다. 시간 초과는 2.1과 같이 `wait` 줄만 다시 실행한다.
- **멈출 조건:** 인스턴스 상태가 `available`이 되지 않고 `failed`나 `incompatible-…`로 바뀐다.

### 2.4 Data API와 마스터 시크릿을 준비한다

```powershell
. {
  Assert-Restored
  $d = Get-Cluster $dst
  $dstArn = $d.DBClusterArn; $dstHost = $d.Endpoint
  if ($d.MasterUserSecret.SecretArn -and $d.MasterUserSecret.SecretArn -ceq $master) { throw '원래 클러스터의 시크릿을 함께 쓰고 있다. 지우지 말고 멈춘다.' }
  if (-not $d.HttpEndpointEnabled) { aws rds enable-http-endpoint --region $r --resource-arn $dstArn --query HttpEndpointEnabled }
  if (-not $d.MasterUserSecret) {
    aws rds modify-db-cluster --region $r --db-cluster-identifier $dst --manage-master-user-password --apply-immediately --query DBCluster.Status --output text
  }
  foreach ($i in 1..30) {
    $d = Get-Cluster $dst
    if ($d.HttpEndpointEnabled -and $d.Status -ceq 'available' -and $d.MasterUserSecret.SecretStatus -ceq 'active') { break }
    if ($i -eq 30) { throw '15분 안에 준비되지 않았다.' }
    Start-Sleep 30
  }
  $dstMaster = $d.MasterUserSecret.SecretArn
  if ($dstMaster -ceq $master) { throw '원래 클러스터의 시크릿을 함께 쓰고 있다. 지우지 말고 멈춘다.' }
  aws secretsmanager tag-resource --region $r --secret-id $dstMaster --tags "Key=Owner,Value=$o" 'Key=Purpose,Value=restore'
  Invoke-Sql $dstArn $dstMaster postgres 'SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1'
  Mark '접속 확인'
}
```

- **정상:** 원래 클러스터에 있던 DB 이름이 나온다.
- **멈출 조건:** `원래 클러스터의 시크릿을 함께 쓰고 있다`. 클러스터를 지우면 관리형 시크릿도 지워지므로([비밀번호 관리][secret]) **5절의 삭제도 하지 말고** AWS 문서나 지원으로 먼저 확인한다.

### 2.5 `pg_cron`이 멈춰 있는지 확인한다

```powershell
. {
  $lib = (Invoke-Sql $dstArn $dstMaster postgres "SELECT current_setting('shared_preload_libraries') AS v").v
  $run = (Invoke-Sql $dstArn $dstMaster postgres "SELECT count(*)::int AS n FROM pg_stat_activity WHERE backend_type ILIKE '%cron%'").n
  $has = (Invoke-Sql $dstArn $dstMaster postgres "SELECT to_regclass('cron.job_run_details') IS NOT NULL AS v").v
  $ran = $has ? (Invoke-Sql $dstArn $dstMaster postgres "SELECT count(*)::int AS n FROM cron.job_run_details WHERE start_time > '$t'").n : 0
  if ($lib -match 'pg_cron' -or $run -ne 0 -or $ran -ne 0) { throw "pg_cron이 돌 수 있다(라이브러리 $lib, 작업 $run, 복원 뒤 실행 $ran)." }
  Mark "pg_cron 멈춤 확인($lib)"
}
```

- **정상:** `pg_cron 멈춤 확인`이 나온다.
- **멈출 조건:** `pg_cron이 돌 수 있다`. 복원한 대화가 이미 지워졌을 수 있으므로 이 클러스터의 데이터는 쓰지 않는다. 5절로 지우고 처음부터 다시 복원한다.

## 3. 복원 시험

목표는 두 가지다. 정한 시각의 행은 있고 그 뒤에 넣은 행은 없음을 확인한다(AC-1). DB 하나만 꺼내 옮길 수 있음을 확인한다.

**시험할 DB:** 원래 클러스터에 `restore_drill`이라는 임시 DB를 만들어 쓴다. `cs_stg`가 있어도 쓰지 않는다.

- 앱 표에 시험 행이 섞이지 않고, 앱 스키마나 이전 작업의 진행 상황에 영향받지 않는다.
- 시점 복구는 클러스터 단위라 어느 DB의 행으로 확인해도 결과가 같다.
- 실제 사용자 데이터가 들어갈 일이 없다. 모두 합성 데이터다.

`cs_stg` DB는 없어도 되지만 덤프에는 **stg용 DB 역할, 시크릿 값, `infra/db-job`과 이미지**가 필요하다(`infra/README.md` "일회성 DB 작업"의 준비와 이미지 올리기). 준비되지 않았으면 시험을 미루는 것을 권한다. 먼저 하면 AC-1만 확인되고, DB 하나를 덤프해 옮기는 3.5는 미검증으로 남는다.

**피할 시간:** 노트 동기화가 도는 시간과 자동 백업·유지 관리 시간대, 만료 대화를 지우는 03:00(KST).

### 3.1 조회하고 원래 설정을 저장한다 (읽기 전용)

```powershell
. {
  $s = Get-Cluster $src
  $s | Select-Object Status, EngineVersion, DBClusterParameterGroup, DBSubnetGroup, BackupRetentionPeriod, EarliestRestorableTime, LatestRestorableTime, PreferredBackupWindow, PreferredMaintenanceWindow
  $same = aws rds describe-db-clusters --region $r --query "DBClusters[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterIdentifier" --output text
  if ($same) { throw "지우지 않은 복원 클러스터가 있다: $same" }
  $lib = aws rds describe-engine-default-cluster-parameters --region $r --db-parameter-group-family aurora-postgresql17 `
    --query "EngineDefaults.Parameters[?ParameterName=='shared_preload_libraries'].ParameterValue" --output text
  "기본 라이브러리: $lib"
  if ($lib -match 'pg_cron') { throw '기본값에 pg_cron이 있다.' }
  $roles = (Invoke-Sql $cluster $master postgres "SELECT count(*)::int AS n FROM pg_roles WHERE rolname IN ('cs_owner_$e', 'cs_backup_$e')" -AllowSource).n
  $drill = (Invoke-Sql $cluster $master postgres "SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'restore\_drill%'" -AllowSource).n
  if ($drill -ne 0) { throw '지난 시험의 DB가 남아 있다.' }
  $canDump = $roles -eq 2
  $before = Get-SourceState
  $before
  Mark "조회 완료. 덤프 시험 가능: $canDump"
}
```

- **정상:** 상태 `available`, 백업 보존 7일, `덤프 시험 가능: True`.
- **적어 둘 것:** `$before`의 값. 창을 닫으면 사라진다. ARN이 들어 있으므로 개인 메모에만 둔다.
- **멈출 조건:** 오류가 나오거나, 상태가 `available`이 아니거나, 백업 보존이 7일이 아니다. `덤프 시험 가능: False`면 위 권고대로 미룰지 정한다.

### 3.2 시험 행을 넣고 시각을 정한다

되돌릴 시각의 앞뒤로 2분씩 비운다. 시각은 PC가 아니라 **DB 시계**로 잰다. 넣기만 하지 않고 고치고 지우기도 해서 실제 손상과 비슷하게 만든다.

| 행 | `$t` 전 | `$t` 뒤 | 복원하면 |
|---|---|---|---|
| `kept` | 넣음 | 그대로 | 있음 |
| `changed` | `old` | `new`로 고침 | `old` |
| `deleted` | 넣음 | 지움 | 있음 |
| `added` | 없음 | 넣음 | 없음 |

```powershell
. {
  $drillSecret = $canDump ? $secrets."owner-$e" : $master
  $owner = $canDump ? " OWNER cs_owner_$e" : ''
  Invoke-Sql $cluster $master postgres "CREATE DATABASE restore_drill$owner" -AllowSource
  Invoke-Sql $cluster $drillSecret restore_drill 'REVOKE CONNECT, TEMPORARY ON DATABASE restore_drill FROM PUBLIC'
  Invoke-Sql $cluster $drillSecret restore_drill 'CREATE TABLE public.restore_marker (label text PRIMARY KEY, note text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp())'
  if ($canDump) {
    Invoke-Sql $cluster $drillSecret restore_drill "GRANT CONNECT ON DATABASE restore_drill TO cs_backup_$e"
    Invoke-Sql $cluster $drillSecret restore_drill "GRANT SELECT ON public.restore_marker TO cs_backup_$e"
  }
  Invoke-Sql $cluster $drillSecret restore_drill "INSERT INTO public.restore_marker (label, note) VALUES ('kept', 'same'), ('changed', 'old'), ('deleted', 'gone')"
  Mark '앞의 행을 넣었다. 2분 기다린다'
  Start-Sleep 120

  $clock = 'SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS n'
  $t = [DateTimeOffset]::FromUnixTimeSeconds((Invoke-Sql $cluster $drillSecret restore_drill $clock).n).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
  Mark "되돌릴 시각: $t"
  Start-Sleep 120

  Invoke-Sql $cluster $drillSecret restore_drill "INSERT INTO public.restore_marker (label, note) VALUES ('added', 'late')"
  Invoke-Sql $cluster $drillSecret restore_drill "UPDATE public.restore_marker SET note = 'new', at = clock_timestamp() WHERE label = 'changed'"
  Invoke-Sql $cluster $drillSecret restore_drill "DELETE FROM public.restore_marker WHERE label = 'deleted'"
  $afterAt = [DateTimeOffset]::FromUnixTimeSeconds((Invoke-Sql $cluster $drillSecret restore_drill $clock).n)
  $gap = Invoke-Sql $cluster $drillSecret restore_drill "SELECT label, note, round(extract(epoch FROM at - '$t'::timestamptz))::int AS seconds FROM public.restore_marker ORDER BY label"
  $gap | Format-Table | Out-Host
  if (($gap | Where-Object label -eq 'kept').seconds -gt -60 -or ($gap | Where-Object label -ne 'kept' | Where-Object seconds -lt 60)) { throw '앞뒤 간격이 1분보다 짧다.' }
  Mark '뒤의 변경을 마쳤다'
}
```

- **정상:** 표에 `added`(양수), `changed`(`new`, 양수), `kept`(음수) 세 줄이 나온다.
- **적어 둘 것:** `되돌릴 시각`. 2절에서 `$t`로 쓴다.
- **멈출 조건:** 오류가 나온다. 비밀번호 오류면 `set-password.ps1`로 stg 비밀번호를 넣었는지 본다. 5.3으로 `restore_drill`을 지우고 다시 한다.

### 3.3 최신 복구 가능 시각을 기다린다

`$t`가 아니라 **뒤의 변경 시각이 지날 때까지** 기다린다. 그래야 `added` 행이 없는 까닭이 "아직 백업되지 않아서"가 아니라 "그 전으로 되돌려서"임을 알 수 있다. 문서에는 보통 현재 시각의 5분 안쪽이라고 적혀 있다([백업 개요][backup]).

```powershell
. {
  foreach ($i in 1..60) {
    $latest = [DateTimeOffset](Get-Cluster $src).LatestRestorableTime
    if ($latest -gt $afterAt) { break }
    if ($i -eq 60) { throw "30분이 지나도 넘지 않았다(최신 $latest)." }
    Start-Sleep 30
  }
  Mark "최신 복구 가능 시각이 뒤의 변경을 지났다: $latest"
}
```

- **정상:** 마지막 줄이 나온다.
- **멈출 조건:** 30분이 지나도 넘지 않는다. 새 클러스터를 만들지 말고 5.3으로 시험 DB를 지운 뒤 자동 백업 상태를 확인한다.

이제 **2절을 2.1부터 2.5까지** 실행하고 돌아온다.

### 3.4 복원된 행을 확인한다 (AC-1)

```powershell
. {
  $sql  = 'SELECT label, note FROM public.restore_marker ORDER BY label'
  $want = 'changed=old|deleted=gone|kept=same'
  $got  = (Invoke-Sql $dstArn $drillSecret restore_drill $sql | ForEach-Object { "$($_.label)=$($_.note)" }) -join '|'
  $now  = (Invoke-Sql $cluster $drillSecret restore_drill $sql | ForEach-Object { "$($_.label)=$($_.note)" }) -join '|'
  "복원: $got"; "원래: $now"
  if ($got -cne $want) { throw 'AC-1 실패: 복원된 행이 다르다.' }
  if ($now -cne 'added=late|changed=new|kept=same') { throw '원래 클러스터의 행이 바뀌었다.' }
  Mark 'AC-1 통과'
}
```

- **정상:** `AC-1 통과`. 복원한 쪽에는 `added`가 없고, 원래 쪽은 바뀐 상태 그대로다.
- **멈출 조건:** `AC-1 실패`. 두 줄을 기록하고 5절로 정리한다. 이전(8번)을 시작하지 않는다.

### 3.5 DB 하나만 꺼내 옮긴다

사설망 안에서 `pg_dump`와 `pg_restore`를 차례로 돌리는 임시 작업을 쓴다. MEG-363의 이미지와 실행 역할을 그대로 쓰고 실행할 명령만 바꾼다. 덤프 파일은 컨테이너 안에만 있고 작업이 끝나면 함께 사라진다.

시험에서는 원래 클러스터에 쓰지 않으려고 **복원한 클러스터 안의 빈 DB `restore_drill_out`** 에 넣는다. 실제 복구(4.3)와는 넣는 곳만 다르다.

먼저 함수를 정의한다. 4절에서도 쓴다.

```powershell
. {
  function Invoke-DbCopy([string] $FromDb, [string] $ToHost, [string] $ToDb, [switch] $ShowError) {
    Assert-Restored
    if (-not $dstHost.StartsWith("$dst.")) { throw '덤프는 복원한 클러스터에서만 읽는다.' }
    if ($ToDb -cnotin 'restore_drill_out', "cs_${e}_restored") { throw "넣을 수 없는 DB다: $ToDb" }
    if ($ShowError -and $FromDb -cne 'restore_drill') { throw '오류 원문에는 행 내용이 들어갈 수 있다. 시험 DB에서만 본다.' }
    $script = @'
set -euo pipefail
umask 077
export PATH=/usr/lib/postgresql/17/bin:$PATH
export PGSSLMODE=verify-full PGSSLROOTCERT=/opt/db-job/rds-ca.pem PGCONNECT_TIMEOUT=10
cd /work
fail() { [ "$SHOW_ERROR" != yes ] || cat err; echo "중단: $1"; exit 1; }
PGPASSWORD=$DB_BACKUP_PASSWORD pg_dump -w -Fc --no-owner -h "$FROM_HOST" -U "cs_backup_$DB_ENV" -d "$FROM_DB" -f one.dump 2>err || fail "덤프하지 못했다"
echo "덤프 완료"
PGPASSWORD=$DB_OWNER_PASSWORD pg_restore -w --exit-on-error --single-transaction --no-owner -h "$TO_HOST" -U "cs_owner_$DB_ENV" -d "$TO_DB" one.dump 2>err || fail "넣지 못했다. 모두 취소됐다"
echo "넣기 완료"
'@
    $def = aws ecs describe-task-definition --region $r --task-definition "$o-cs-db-job-$e" --query taskDefinition --output json | ConvertFrom-Json
    $c   = $def.containerDefinitions[0]
    $vars = [ordered]@{ DB_ENV = $e; FROM_HOST = $dstHost; FROM_DB = $FromDb; TO_HOST = $ToHost; TO_DB = $ToDb; SHOW_ERROR = $ShowError ? 'yes' : 'no' }
    $new = @{
      family = "$o-cs-db-restore-$e"; requiresCompatibilities = @('FARGATE'); networkMode = 'awsvpc'; cpu = '256'; memory = '512'
      executionRoleArn = $def.executionRoleArn; runtimePlatform = $def.runtimePlatform
      tags = @(@{ key = 'Owner'; value = $o }, @{ key = 'Purpose'; value = 'restore' })
      containerDefinitions = @(@{
        name = 'db-copy'; image = $c.image; essential = $true
        entryPoint = @('bash', '-c'); command = @($script.Replace("`r", ''))
        environment = @($vars.GetEnumerator() | ForEach-Object { @{ name = $_.Key; value = $_.Value } })
        secrets = @($c.secrets)
        logConfiguration = @{ logDriver = 'awslogs'; options = @{
          'awslogs-group' = "/ecs/$o-cs-db-job-$e"; 'awslogs-region' = $r; 'awslogs-stream-prefix' = 'restore' } }
      })
    }
    $file = New-TemporaryFile
    try {
      $new | ConvertTo-Json -Depth 10 -EscapeHandling EscapeNonAscii | Set-Content -LiteralPath $file -Encoding utf8NoBOM
      $arn = aws ecs register-task-definition --region $r --cli-input-json "file://$($file.FullName)" --query taskDefinition.taskDefinitionArn --output text
    } finally { Remove-Item -LiteralPath $file }
    Invoke-Task $arn 'db-copy' 'restore'
  }
}
```

작업 정의에는 비밀번호가 들어가지 않는다. 기존 작업 정의처럼 시크릿을 가리키기만 한다.

```powershell
. {
  if (-not $canDump) { throw 'DB 역할이 없어 할 수 없다. 이 단계는 미검증으로 기록한다.' }
  Mark '덤프 시작'
  Invoke-Sql $dstArn $dstMaster postgres "CREATE DATABASE restore_drill_out OWNER cs_owner_$e"
  Invoke-DbCopy -FromDb restore_drill -ToHost $dstHost -ToDb restore_drill_out -ShowError
  $out = (Invoke-Sql $dstArn $drillSecret restore_drill_out $sql | ForEach-Object { "$($_.label)=$($_.note)" }) -join '|'
  if ($out -cne $want) { throw "옮긴 행이 다르다: $out" }
  Mark 'DB 하나 옮기기 통과'
}
```

- **정상:** `덤프 완료`, `넣기 완료`, `DB 하나 옮기기 통과`.
- **멈출 조건:** `중단:`이 나온다. 시험 데이터라 오류 원문이 함께 나온다. 원인을 고친 뒤 빈 DB부터 다시 만든다.
- **이 시험으로 알 수 없는 것:** 앱 스키마(표 26개, 함수, 권한)를 통째로 옮기는 것과 실제 데이터 크기에서 걸리는 시간. `cs_stg`에 데이터가 들어간 뒤(8번) 4.2와 4.3을 stg로 한 번 연습하는 것을 권한다.

이제 5절로 정리한다. **정리까지 해야 시험이 끝난다(AC-3).**

## 4. 실제로 손상됐을 때

원본 DB가 Aurora로 옮겨 간 뒤에 쓰는 절차다. 여기 나오는 전환 단계(4.4)는 3절 시험에 들어 있지 않다. **운영에 쓰기 전에 stg로 연습한다.**

**되돌리면 잃는 것:** 정한 시각 뒤에 `cs_<env>`에 쌓인 모든 기록. 손상된 DB는 이름을 바꿔 남겨 두므로 필요한 행은 나중에 찾아볼 수 있다.

### 4.1 더 나빠지지 않게 하고 시각을 정한다

1. 발견한 시각을 적는다. 시점 복구는 7일까지만 된다. 손상이 7일보다 오래됐으면 4.6으로 간다.
2. 앱의 쓰기를 멈춘다. 점검 모드(MEG-356)가 있으면 켜고, ECS 서비스를 0대로 줄인다. 지금 대수를 먼저 적어 둔다. 복구가 끝날 때까지 이 환경에 배포하지 않는다.
   ```powershell
   . {
     $svc = "$o-cs-app-$e"
     $count = aws ecs describe-services --region $r --cluster "$o-cs-app" --services $svc --query 'services[0].desiredCount' --output text
     "지금 대수: $count"
     aws ecs update-service --region $r --cluster "$o-cs-app" --service $svc --desired-count 0 --query service.desiredCount
     aws ecs wait services-stable --region $r --cluster "$o-cs-app" --services $svc
   }
   ```
3. 손상 직전의 시각을 찾는다. 배포·마이그레이션 시각, 앱 로그, 표의 `updated_at`을 본다. 그 시각을 **사람이 정해** `$t`에 UTC로 넣는다.
   ```powershell
   . {
     $t = '<2026-12-30T05:10:00Z 꼴>'
     $before = Get-SourceState
     $before
   }
   ```

**멈출 조건:** 손상 시각을 모르겠으면 넉넉히 앞선 시각으로 먼저 복원해 확인한다. 원래 클러스터는 그대로이므로 다른 시각으로 다시 복원할 수 있다. 이때는 앞의 복원 클러스터를 먼저 지운다.

### 4.2 복원하고 값을 확인한다

**2절을 2.1부터 2.5까지** 실행한다. 그다음 복원한 DB에서 손상이 없는지 사람이 조회하고, 표마다 행 수와 체크섬을 저장한다. `verify`는 읽기 전용 역할로 돈다.

```powershell
. {
  function Get-DbVerify([string] $DbHost) {
    $over = @{ containerOverrides = @(@{ name = 'db-job'; command = @('verify'); environment = @(@{ name = 'DB_HOST'; value = $DbHost }) }) } | ConvertTo-Json -Depth 6 -Compress
    Invoke-Task "$o-cs-db-job-$e" 'db-job' 'job' $over | Where-Object { $_ -cmatch '^[a-z0-9_]+\|\d+\|' }
  }
  $good = Get-DbVerify $dstHost
  $good
  Mark "복원한 DB 확인: 표 $(@($good).Count)개"
}
```

- **정상:** 표 이름, 행 수, 체크섬이 나온다. 표 개수가 `db/migrations`의 표 개수와 같아야 한다.
- **멈출 조건:** 손상된 값이 여기에도 있다. 더 이른 시각으로 다시 복원한다.

### 4.3 원래 클러스터의 새 DB로 옮긴다

손상된 DB에 덮어쓰지 않는다. 옆에 `cs_<env>_restored`를 만들어 넣는다. 먼저 3.5의 `Invoke-DbCopy` 함수 블록을 실행한다.

```powershell
. {
  $new = "cs_${e}_restored"
  Invoke-Sql $cluster $master postgres "CREATE DATABASE $new OWNER cs_owner_$e" -AllowSource
  Invoke-Sql $cluster $master postgres "REVOKE CONNECT, TEMPORARY ON DATABASE $new FROM PUBLIC" -AllowSource
  Invoke-Sql $cluster $master postgres "GRANT CONNECT ON DATABASE $new TO cs_authenticator_$e, cs_backup_$e" -AllowSource
  Invoke-DbCopy -FromDb "cs_$e" -ToHost (Get-Cluster $src).Endpoint -ToDb $new
  Mark '새 DB에 넣었다'
}
```

- **정상:** `덤프 완료`, `넣기 완료`. 접속 권한은 DB마다 따로라 덤프에 들어 있지 않아 다시 준다(`db/migrations/cluster/01_database.sql`과 같은 권한).
- **멈출 조건:** `중단:`이 나온다. 앱이 쓰는 DB는 그대로다. `cs_<env>_restored`를 지우고 다시 한다.

### 4.4 이름을 바꿔 전환한다

**사람이 승인한 뒤에 한다.** 앱이 멈춰 있어야 한다.

```powershell
. {
  $n = (Invoke-Sql $cluster $master postgres "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname IN ('cs_$e', 'cs_${e}_restored')" -AllowSource).n
  if ($n -ne 0) { throw "아직 접속이 $n 개 있다. 앱이 멈췄는지 보고 몇 분 뒤 다시 한다." }
  Invoke-Sql $cluster $master postgres "ALTER DATABASE cs_$e RENAME TO cs_${e}_damaged" -AllowSource
  Invoke-Sql $cluster $master postgres "ALTER DATABASE cs_${e}_restored RENAME TO cs_$e" -AllowSource
  $now = Get-DbVerify (Get-Cluster $src).Endpoint
  if (Compare-Object @($good) @($now)) { throw '복원한 값과 다르다. 앱을 켜지 않는다.' }
  Mark '전환 확인'
}
```

- **정상:** `전환 확인`.
- **두 번째 이름 바꾸기에서 실패하면** `cs_<env>`가 없는 상태다. 원인을 고치고 그 문장만 다시 보낸다. 포기하려면 `cs_<env>_damaged`를 `cs_<env>`로 되돌린다.
- **되돌리기:** 앱을 켜기 전이면 두 이름을 거꾸로 바꾼다. 앱을 켠 뒤에 되돌리면 그 사이의 기록을 잃는다.

### 4.5 앱을 켜고 정리한다

1. 서비스를 적어 둔 대수로 되돌리고 점검 모드를 끈다.
   ```powershell
   aws ecs update-service --region $r --cluster "$o-cs-app" --service $svc --desired-count $count --query service.desiredCount
   ```
2. 로그인, 노트, 즐겨찾기, 퀴즈를 확인한다.
3. 원래 클러스터의 예약을 확인한다. 예약은 DB 이름으로 연결되므로 새 DB에 그대로 적용된다. `active`가 `true`인 한 줄이 나와야 한다.
   ```powershell
   Invoke-Sql $cluster $master postgres "SELECT jobname, database, active FROM cron.job WHERE jobname = 'agent-purge-expired-$e'" -AllowSource
   ```
4. 5절로 복원한 클러스터를 지운다. 5.3은 시험용이므로 건너뛴다.
5. `cs_<env>_damaged`는 바로 지우지 않는다. 필요한 행이 없는지 확인하고 사람이 삭제를 정한다. 손상 원인이 남아 있으면 같은 일이 반복되므로 원인을 먼저 고친다.

### 4.6 다른 상황

- **7일이 지났다:** AWS Backup의 주간 백업(볼트 `<owner>-nrag-aurora-weekly`)으로 복원한다. 백업 역할에는 복원 권한이 없다. Aurora는 이 백업을 수동 스냅숏으로 다루므로([백업 요금][backupcost]) 사람의 권한으로 `restore-db-cluster-from-snapshot`을 쓸 수 있을 것으로 보지만 **미확인**이다. 이 명령은 버전을 정하지 않으면 기본 엔진 버전으로 만들고, 네트워크와 파라미터 그룹도 기본값을 붙인다([스냅숏 복원][snapshot]). 원래 엔진 버전과 2.1의 서브넷 그룹, 보안 그룹, 파라미터 그룹, 용량, 태그를 직접 지정한다. 그다음은 2.2부터 같다.
- **클러스터가 통째로 없어졌다:** 이 문서로는 복구할 수 없다. 앱, 동기화, Terraform이 모두 클러스터 이름을 가리키므로 같은 이름으로 복원하는 절차가 따로 필요하다.

## 5. 정리

지우는 순서는 **인스턴스 → 클러스터 → 작업 정의 → 시험 DB**다. 인스턴스가 남아 있으면 클러스터가 지워지지 않는다([삭제][delete]). 인스턴스를 먼저 지우면 가장 비싼 ACU 요금도 먼저 멈춘다.

**최종 스냅숏은 남기지 않는다.** 원래 클러스터의 과거를 복사한 것이고, 원본의 백업이 그대로 있다. 스냅숏은 스스로 만료되지 않아 지울 때까지 데이터와 요금이 남는다. 자동 백업도 함께 지운다.

### 5.1 복원한 클러스터를 지운다

```powershell
. {
  Assert-Restored
  $d = Get-Cluster $dst
  $dstSecret = $d.MasterUserSecret.SecretArn
  if ($dstSecret -and $dstSecret -ceq $master) { throw '원래 클러스터의 시크릿을 함께 쓰고 있다. 지우지 않는다.' }
  if (-not ($d.TagList | Where-Object { $_.Key -ceq 'Purpose' -and $_.Value -ceq 'restore' })) { throw '이 절차로 만든 클러스터가 아니다.' }
  "지울 클러스터: $($d.DBClusterIdentifier)"
  foreach ($m in $d.DBClusterMembers.DBInstanceIdentifier) {
    aws rds delete-db-instance --region $r --db-instance-identifier $m --query DBInstance.DBInstanceStatus --output text
    aws rds wait db-instance-deleted --region $r --db-instance-identifier $m
  }
  aws rds delete-db-cluster --region $r --db-cluster-identifier $dst --skip-final-snapshot --delete-automated-backups --query DBCluster.Status --output text
  aws rds wait db-cluster-deleted --region $r --db-cluster-identifier $dst
  Mark '클러스터 삭제 완료'
}
```

- **정상:** `deleting` 다음에 `클러스터 삭제 완료`. 시간 초과면 남은 상태를 조회하고 `wait`부터 다시 한다.
- **멈출 조건:** `이 절차로 만든 클러스터가 아니다`. `$dst`를 확인한다.

### 5.2 임시 작업 정의를 지운다

덤프를 실행했을 때만 한다.

```powershell
. {
  $defs = @(aws ecs list-task-definitions --region $r --family-prefix "$o-cs-db-restore-$e" --query taskDefinitionArns --output json | ConvertFrom-Json | Where-Object { $_ })
  foreach ($a in $defs) {
    aws ecs deregister-task-definition --region $r --task-definition $a --query taskDefinition.status --output text
    aws ecs delete-task-definitions --region $r --task-definitions $a --query 'taskDefinitions[].status' --output text
  }
  Mark "작업 정의 $($defs.Count)개 삭제"
}
```

작업 로그는 기존 로그 그룹에 30일 남았다가 지워진다. 행 내용은 들어 있지 않다. 시험에서 덤프가 실패했다면 합성 데이터의 오류 원문이 남는다.

### 5.3 시험 DB를 지운다 (시험에서만)

원래 클러스터에서 지우는 명령이다. 이름을 바꾸지 말고 그대로 실행한다.

```powershell
. {
  Invoke-Sql $cluster $master postgres 'DROP DATABASE restore_drill WITH (FORCE)' -AllowSource
  Mark '시험 DB 삭제'
}
```

### 5.4 남은 것이 없는지 확인한다 (읽기 전용, AC-3)

```powershell
. {
  $left = @(
    aws rds describe-db-clusters --region $r --query "DBClusters[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterIdentifier" --output text
    aws rds describe-db-instances --region $r --query "DBInstances[?starts_with(DBInstanceIdentifier, '$o-restore-')].DBInstanceIdentifier" --output text
    aws rds describe-db-cluster-snapshots --region $r --query "DBClusterSnapshots[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterSnapshotIdentifier" --output text
    aws rds describe-db-cluster-automated-backups --region $r --query "DBClusterAutomatedBackups[?starts_with(DBClusterIdentifier, '$o-restore-')].DBClusterIdentifier" --output text
    aws ecs list-task-definitions --region $r --family-prefix "$o-cs-db-restore-$e" --query 'taskDefinitionArns[]' --output text
    if ($dstSecret) { aws secretsmanager list-secrets --region $r --query "SecretList[?ARN=='$dstSecret'].Name" --output text }
    (Invoke-Sql $cluster $master postgres "SELECT datname FROM pg_database WHERE datname LIKE 'restore\_drill%'" -AllowSource).datname
  ) | Where-Object { $_ -and $_ -ne 'None' }
  if ($left) { throw "남은 것: $($left -join ', ')" }
  if ((Get-SourceState) -cne $before) { throw '원래 클러스터의 설정이 달라졌다. $before와 비교한다.' }
  Mark '남은 리소스 없음, 원래 클러스터 설정 그대로'
}
terraform -chdir=infra/nrag-aurora plan   # No changes.여야 한다
```

- **정상:** `남은 리소스 없음, 원래 클러스터 설정 그대로`와 `No changes.`.
- **다르게 나올 수 있는 것:** 삭제 직후에는 목록에 잠시 남을 수 있다. 몇 분 뒤 다시 조회한다. 창을 다시 열어 `$dstSecret`이 비어 있으면 Secrets Manager 콘솔에서 `Purpose=restore` 태그로 찾는다.
- 다음 날 Cost Explorer에서 RDS 요금이 평소 수준인지 본다.

## 6. 걸린 시간과 판단

`Mark`가 찍은 시각을 옮겨 적는다.

| 단계 | 시작 | 끝 | 걸린 시간 | 메모 |
|---|---|---|---|---|
| 3.1 조회 | | | | |
| 3.2 시험 행 | | | | 4분은 일부러 기다린 시간 |
| 3.3 복구 가능 시각 대기 | | | | |
| 2.1 클러스터 만들기 | | | | |
| 2.2 설정 확인 | | | | 엔진 버전: / Data API: / 마스터 시크릿: |
| 2.3 인스턴스 만들기 | | | | |
| 2.4·2.5 접속과 `pg_cron` 확인 | | | | |
| 3.4 행 비교 | | | | |
| 3.5 DB 하나 옮기기 | | | | 데이터 크기: |
| 5절 정리 | | | | 복구 시간에는 넣지 않는다 |

**1영업일 판단 [제안]:** 1영업일을 업무 시간 8시간으로 본다. MEG-329의 결정에는 시간 수가 없다.

- **통과:** 2.1을 시작해 3.5를 마칠 때까지 4시간 이하. 나머지 4시간은 손상 시각을 찾고, 값을 확인하고, 전환하는 데 쓴다.
- **다시 판단:** 4시간을 넘고 8시간 이하. 가장 오래 걸린 단계를 줄일 수 있는지 보고 사람이 정한다.
- **실패:** 8시간 초과. 이전을 시작하지 않는다.

시험 DB는 아주 작다. 원본 DB가 들어온 뒤에는 덤프 시간이 늘어나므로 stg 연습에서 다시 잰다.

## 7. `db-backup.yml`을 끄는 기준

이 워크플로는 Supabase를 백업한다. 전환한 뒤에도 Supabase로 되돌릴 수 있는 2주 동안은 그대로 돌린다. 실제로 끄는 일은 Aurora 이전 9번 이슈에서 사람이 한다.

아래를 **모두** 만족하면 끈다.

- [ ] 전환일부터 14일이 지났고, 사람이 Supabase로 되돌리지 않기로 정해 기록했다.
- [ ] 3절의 복원 시험에 통과했다.
- [ ] Aurora의 복구 가능 구간이 7일이다(`EarliestRestorableTime`이 약 7일 전, `LatestRestorableTime`이 약 5분 전).
- [ ] 전환 뒤의 AWS Backup 주간 백업이 2개 이상 `COMPLETED`다.
- [ ] 이미지 백업을 대신할 방법이 있다. 이 워크플로는 사전 이미지도 백업하는데 Aurora 백업에는 이미지가 없다.
- [ ] 끄기 직전에 한 번 수동으로 실행해 성공했다.

하나라도 빠지면 계속 돌린다. 되돌리기를 했다면 끄지 않는다. Supabase가 다시 원본이다.

**끄는 방법:** GitHub **Actions → DB Backup → Disable workflow**. 파일, 비밀값, S3 백업은 이때 지우지 않는다. S3 백업은 보관 기간을 정한 뒤 따로 지운다.

## 8. 비용

서울 리전 공개 가격표로 계산했다(조회일 2026-12-28, 세금 제외). 실제 금액은 다음 날 Cost Explorer에서 확인한다.

| 항목 | 단가(USD) | 출처(게시일) |
|---|---|---|
| Aurora Serverless v2 | ACU 시간당 0.20 | [RDS 가격표][price-rds] (2026-12-18) |
| 저장 공간 | GB당 월 0.12 | 같음 |
| I/O | 100만 건당 0.24 | 같음 |
| 시크릿 | 1개당 월 0.40 | [Secrets Manager 가격표][price-sm] (2026-12-10) |
| Fargate | vCPU 시간당 0.04656, GB 시간당 0.00511 | [ECS 가격표][price-ecs] (2026-12-10) |
| 공인 IPv4 | 시간당 0.005 | [VPC 가격표][price-vpc] (2026-12-14) |

**시험 한 번** (한 달은 730시간, 저장 공간은 넉넉히 10GB로 가정)

| 항목 | 예상: 3시간, 0.5 ACU | 최댓값: 8시간, 2 ACU |
|---|---|---|
| ACU | 0.5 × 3 × 0.20 = 0.30 | 2 × 8 × 0.20 = 3.20 |
| 저장 공간 | 10 × 0.12 × 3 ÷ 730 = 0.005 | 10 × 0.12 × 8 ÷ 730 = 0.013 |
| I/O | 10만 건 = 0.024 | 100만 건 = 0.24 |
| 시크릿 | 0.40 × 3 ÷ 730 = 0.002 | 0.40 × 8 ÷ 730 = 0.004 |
| 덤프 작업(0.25 vCPU, 0.5GB, IP 1개) | 0.0192 × 20분 = 0.006 | 0.0192 × 1시간 = 0.019 |
| 원래 클러스터가 더 쓰는 ACU | 0 | 1.5 × 1 × 0.20 = 0.30 |
| **합계** | **약 0.34** | **약 3.78** |

- 켜져 있는 동안 시간당 약 0.10(0.5 ACU)~0.40(2 ACU)이다.
- 3시간은 측정값이 아니라 **추정**이다. 클러스터가 켜져 있는 시간을 넉넉히 잡았다. 실제 시간은 이번 시험에서 잰다.
- 자동 백업은 보존 1일이라 요금이 없다([백업 요금][backupcost]). Data API 호출은 100번에 0.0001 미만이라 뺐다.

**지우는 것을 잊으면** 하루에 약 **2.45**(0.5 ACU: 2.40 + 저장 0.04 + 시크릿 0.01), 최대 약 9.65(2 ACU)다. 30일이면 약 74~290이다. 지금의 ACU 경보는 원래 클러스터만 보므로 **복원한 클러스터에는 경보가 없다.** 시험은 그날 안에 정리까지 끝낸다.

## 9. 아직 확인하지 않은 것

| 미확인 | 확인하는 곳 |
|---|---|
| 1절 표의 "미확인" 항목(엔진 버전, Data API, 마스터 시크릿) | 2.2와 2.4 |
| 단계별 시간 | 6절 |
| Data API가 `CREATE DATABASE`와 `DROP DATABASE … WITH (FORCE)`를 받는지 | 3.2와 5.3. `FORCE`가 거절되면 빼고, 접속이 끊긴 뒤 다시 한다 |
| `pg_dump`·`pg_restore`가 위 역할의 권한만으로 되는지 | 3.5는 작은 표, 앱 스키마는 stg 연습 |
| 4.4의 이름 바꾸기 | stg 연습 |
| AWS Backup 백업을 RDS 명령으로 복원할 수 있는지 | 4.6. 필요하면 별도 시험 |

[pitr]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-pitr.html
[cli]: https://docs.aws.amazon.com/cli/latest/reference/rds/restore-db-cluster-to-point-in-time.html
[dataapi]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/data-api.enabling.html
[secret]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-secrets-manager.html
[backup]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Backups.html
[backupcost]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-storage-backup.html
[snapshot]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-restore-snapshot.html
[delete]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/USER_DeleteCluster.html
[pgcron]: https://github.com/citusdata/pg_cron
[price-rds]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/ap-northeast-2/index.csv
[price-sm]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSSecretsManager/current/ap-northeast-2/index.csv
[price-ecs]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonECS/current/ap-northeast-2/index.csv
[price-vpc]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/ap-northeast-2/index.csv
