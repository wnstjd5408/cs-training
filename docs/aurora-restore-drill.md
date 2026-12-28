# Aurora 복원 시험

**2026-12-28에 stg에서 한 번 했다(MEG-366).** 이번 시험은 사람의 승인을 받아 AI 세션이 실행했다. 다시 할 때도 사람이 비용을 승인한 뒤에만 실행한다. 실제로 손상됐을 때는 [Aurora 데이터가 손상됐을 때](aurora-restore.md)를 따른다.

| 확인할 것 | 결과 |
|---|---|
| AC-1. 정한 시각의 상태로 돌아가는가 | 통과. 되돌릴 시각은 `2026-12-28T07:33:58Z`. 앞의 행은 남았고, 뒤의 추가·변경·삭제는 반영되지 않았다 |
| AC-2. 1영업일 안에 끝나는가 | 복원 시작부터 DB 하나를 옮길 때까지 19분 12초. 제안한 기준(4시간 이하)을 만족한다. 작은 시험 DB라 실제 데이터에서 걸리는 시간은 모른다 |
| AC-3. 시험용 클러스터를 지웠는가 | 통과. 남은 리소스가 없고, 정리한 뒤 `infra/nrag-aurora`의 plan은 `No changes`였다 |

**확인하지 않은 것:** `Sync-RestoredPassword`, `Stop-App`과 `Start-App`, `Switch-RestoredDb`, `Set-PurgeSchedule`은 실제로 돌리지 않았다. 단계별 시간은 7단계에 있다.

아래는 시험 절차다.

- **확인할 것:** 정한 시각의 행은 복원되고 그 뒤의 행은 없는가(AC-1). 1영업일 안에 끝나는가(AC-2). 시험용 클러스터를 지웠는가(AC-3).
- **비용:** 약 0.34달러(3시간), 최대 약 3.78달러. **지우는 것을 잊으면 하루 약 2.45달러, 최대 약 9.65달러다.** 계산은 부록 B에 있다.
- **지켜야 할 것:** 3단계를 실행했으면 어떤 이유로 멈춰도 그날 안에 6단계까지 끝낸다. 복원한 클러스터에는 요금 경보가 없다.

**먼저 준비돼 있어야 한다.** 하나라도 없으면 과금 전에 1단계에서 멈춘다.

- stg의 DB 역할과 `cs_stg` DB, 마이그레이션, 시크릿 값(`infra/README.md` "일회성 DB 작업")
- `infra/db-job`과 stg 이미지
- 이 PC에서 `infra/nrag-aurora`와 `infra/db-job` **둘 다** `terraform init`

**만료 대화 정리 예약이 없어도 시험할 수 있다.** 2026-12-28 시험 때도 없었다. 다만 이때는 `pg_cron`의 라이브러리와 프로세스가 없다는 것까지만 확인된다. 실제 예약이 복원한 클러스터에서 돌지 않는지는 예약을 만든 뒤 stg 연습에서 본다.

**시험할 DB:** 원래 클러스터에 임시 DB `restore_drill`을 만들고 합성 행만 넣는다. 끝나면 지운다. 원래 클러스터에 생기는 변화는 이것뿐이다. `cs_stg`에 넣지 않는 까닭은 앱 표에 시험 행이 섞이지 않게 하려는 것이다. 시점 복구는 클러스터 단위라 어느 DB로 확인해도 결과가 같다.

**피할 시간:** 노트 동기화, 자동 백업과 유지 관리 시간대, 만료 대화를 지우는 03:00(KST) 앞뒤.

## 1. 준비 상태를 확인한다

PowerShell 7.4 이상의 새 창을 저장소 루트에서 연다. 날짜는 시작한 날이고, 날이 바뀌어도 같은 값을 쓴다.

```powershell
$env:AWS_PROFILE = '<프로필>'
aws configure export-credentials --format powershell | Out-String | Invoke-Expression
. ./infra/nrag-db/restore.ps1 -Owner <owner> -Environment stg -Date <yyyymmdd>
Remove-Item Env:AWS_ACCESS_KEY_ID, Env:AWS_SECRET_ACCESS_KEY, Env:AWS_SESSION_TOKEN, Env:AWS_CREDENTIAL_EXPIRATION -ErrorAction Ignore
```

`aws login`에서 내보낸 자격 증명은 약 15분 뒤 만료된다. 불러올 때 terraform에만 쓰고 바로 지운다. 그 뒤의 aws CLI는 `AWS_PROFILE`을 쓴다.

**창을 닫았으면** 이 블록만 다시 실행하고 멈춘 단계부터 이어서 한다. 정한 시각 같은 값은 이 PC에 저장돼 있다.

```powershell
. {
  if ($e -cne 'stg') { throw '시험은 stg로 한다.' }
  Get-Cluster $src | Select-Object Status, EngineVersion, BackupRetentionPeriod, EarliestRestorableTime, LatestRestorableTime, PreferredBackupWindow, PreferredMaintenanceWindow
  $n = (Invoke-Sql source postgres "SELECT count(*)::int AS n FROM pg_roles WHERE rolname IN ('cs_owner_$e', 'cs_backup_$e')" -AllowSource).n
  if ($n -ne 2) { throw 'stg DB 역할이 없다. infra/README.md "일회성 DB 작업"을 먼저 끝낸다.' }
  if (Invoke-Sql source postgres "SELECT datname FROM pg_database WHERE datname LIKE 'restore\_drill%'" -AllowSource) { throw '지난 시험의 DB가 남아 있다. 6단계로 지운다.' }
  if (Get-ClusterStatus $dst) { throw "$dst 가 이미 있다. 시험을 이어서 하는 중이면 3단계로 간다." }
  Invoke-Task "$o-cs-db-job-$e" 'db-job' 'job'
  Get-DbVerify source
  Save-SourceState
}
```

끝의 두 작업은 이미지, 네트워크, owner와 backup 비밀번호가 실제로 되는지 읽기만 하며 확인한다.

- **정상:** 상태 `available`, 백업 보존 7일, 마지막에 `원래 클러스터의 설정을 저장했다. 정리 예약: …`. `없음`이나 `켜짐`이면 계속한다. `꺼짐`이면 까닭을 확인하고 켠 뒤 시작한다.
- **멈출 조건:** 오류가 나온다. **아직 과금된 것은 없다.** 준비를 끝내고 다시 한다.

## 2. 시험 행을 넣고 시각을 정한다

되돌릴 시각의 앞뒤로 2분씩 비운다. 시각은 PC가 아니라 DB 시계로 잰다.

| 행 | 정한 시각 전 | 정한 시각 뒤 | 복원하면 |
|---|---|---|---|
| `kept` | 넣음 | 그대로 | 있음 |
| `changed` | `old` | `new`로 고침 | `old` |
| `deleted` | 넣음 | 지움 | 있음 |
| `added` | 없음 | 넣음 | 없음 |

```powershell
. {
  function Drill([string] $Sql) { Invoke-Sql source restore_drill $Sql -As owner }
  $clock = 'SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS n'

  Invoke-Sql source postgres "CREATE DATABASE restore_drill OWNER cs_owner_$e" -AllowSource
  Drill 'REVOKE CONNECT, TEMPORARY ON DATABASE restore_drill FROM PUBLIC'
  Drill "GRANT CONNECT ON DATABASE restore_drill TO cs_backup_$e"
  Drill 'CREATE TABLE public.restore_marker (label text PRIMARY KEY, note text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp())'
  Drill "GRANT SELECT ON public.restore_marker TO cs_backup_$e"
  Drill "INSERT INTO public.restore_marker (label, note) VALUES ('kept', 'same'), ('changed', 'old'), ('deleted', 'gone')"
  Mark '앞의 행을 넣었다. 2분 기다린다'
  Start-Sleep 120

  $utc = [DateTimeOffset]::FromUnixTimeSeconds((Drill $clock).n).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
  Set-RestoreTime $utc
  Start-Sleep 120

  Drill "INSERT INTO public.restore_marker (label, note) VALUES ('added', 'late')"
  Drill "UPDATE public.restore_marker SET note = 'new', at = clock_timestamp() WHERE label = 'changed'"
  Drill "DELETE FROM public.restore_marker WHERE label = 'deleted'"
  $rows = Drill "SELECT label, note, round(extract(epoch FROM at - '$utc'::timestamptz))::int AS seconds FROM public.restore_marker ORDER BY label"
  $rows | Format-Table | Out-Host
  if (($rows | Where-Object label -eq 'kept').seconds -gt -60 -or ($rows | Where-Object label -ne 'kept' | Where-Object seconds -lt 60)) { throw '앞뒤 간격이 1분보다 짧다.' }
  Set-RestoreState AfterAt (Drill $clock).n   # 1970년부터 센 초
  Mark '뒤의 변경을 마쳤다'
}
```

- **정상:** `added`와 `changed`는 양수, `kept`는 음수로 나오고, `뒤의 변경을 마쳤다`가 찍힌다.
- **멈추거나 창이 닫혔으면** 6단계의 `DROP DATABASE` 줄로 시험 DB를 지우고 이 단계를 처음부터 다시 한다.

이제 최신 복구 가능 시각이 **뒤의 변경을 지날 때까지** 기다린다. 그래야 `added` 행이 없는 까닭이 "아직 백업되지 않아서"가 아니라 "그 전으로 되돌려서"임을 알 수 있다. 보통 5분 안쪽이다([백업 개요][backup]).

```powershell
. {
  $after = Get-RestoreState AfterAt
  Wait-Until '최신 복구 가능 시각' 30 { ([DateTimeOffset] (Get-Cluster $src).LatestRestorableTime).ToUnixTimeSeconds() -gt $after }
  Mark '최신 복구 가능 시각이 뒤의 변경을 지났다'
}
```

- **멈출 조건:** `저장된 값이 없다: AfterAt`이면 위 블록이 끝나지 않은 것이다. 30분이 지나도 넘지 않으면 자동 백업 상태를 확인한다. 어느 쪽이든 3단계로 가지 않는다.

## 3. 새 클러스터로 복원한다

**지금부터 과금된다.** 지울 시각을 달력 알림으로 먼저 잡는다.

```powershell
New-RestoredCluster
```

- **정상:** 마지막에 `복원한 클러스터 준비 완료`가 나온다. 중간의 `설정 확인` 줄에 나온 엔진 버전, Data API, 마스터 시크릿 값을 부록 A에 적는다.
- **중간에 멈췄으면** 원인을 고치고 같은 명령을 다시 실행한다. 이미 만든 것은 이어서 쓴다. 고칠 수 없으면 6단계로 가서 지운다.
- **`원래 클러스터의 마스터 시크릿을 함께 쓰고 있다`가 나오면** 클러스터를 지우지 않는다. `Remove-RestoredInstance`로 인스턴스만 지워 ACU 요금을 멈추고 AWS 지원에 묻는다.

## 4. 복원된 행을 확인한다 (AC-1)

```powershell
. {
  $sql = 'SELECT label, note FROM public.restore_marker ORDER BY label'
  $got = (Invoke-Sql restored restore_drill $sql -As owner | ForEach-Object { "$($_.label)=$($_.note)" }) -join '|'
  $now = (Invoke-Sql source restore_drill $sql -As owner | ForEach-Object { "$($_.label)=$($_.note)" }) -join '|'
  "복원: $got"; "원래: $now"
  if ($got -cne 'changed=old|deleted=gone|kept=same') { throw 'AC-1 실패: 복원된 행이 다르다.' }
  if ($now -cne 'added=late|changed=new|kept=same') { throw '원래 클러스터의 행이 바뀌었다.' }
  Mark 'AC-1 통과'
}
```

- **정상:** `AC-1 통과`. 복원한 쪽에는 `added`가 없고, 원래 쪽은 바뀐 상태 그대로다.
- **멈출 조건:** `AC-1 실패`. 두 줄을 기록하고 6단계로 지운다. 데이터 이전(8번 이슈)을 시작하지 않는다.

## 5. DB 하나만 꺼내 옮긴다

실제 복구와 같은 작업으로 옮긴다. 원래 클러스터에 쓰지 않으려고 **복원한 클러스터 안의 빈 DB**에 넣는 것만 다르다.

```powershell
. {
  Invoke-Sql restored postgres "CREATE DATABASE restore_drill_out OWNER cs_owner_$e"
  Invoke-DbCopy -FromDb restore_drill -To restored -ToDb restore_drill_out
  $out = (Invoke-Sql restored restore_drill_out 'SELECT label, note FROM public.restore_marker ORDER BY label' -As owner | ForEach-Object { "$($_.label)=$($_.note)" }) -join '|'
  if ($out -cne 'changed=old|deleted=gone|kept=same') { throw "옮긴 행이 다르다: $out" }
  Mark 'DB 하나 옮기기 통과'
}
```

- **정상:** `덤프 완료`, `넣기 완료`, `DB 하나 옮기기 통과`.
- **작업이 끝나지 않으면** 새 창에서 `Assert-NoCopyRunning`을 실행해 오류에 나온 `aws ecs stop-task` 명령으로 멈춘다. 멈추기 전에는 클러스터도 지울 수 없다.
- **실패했으면** 원인을 고치고 `Invoke-Sql restored postgres 'DROP DATABASE restore_drill_out'` 다음에 다시 한다.
- **알 수 없는 것:** 앱의 표 26개와 함수, 권한을 통째로 옮기는 것, 실제 데이터 크기에서 걸리는 시간, 이름을 바꿔 전환하는 단계. `cs_stg`에 데이터가 들어간 뒤 [손상 절차](aurora-restore.md)를 stg로 한 번 연습하는 것을 권한다.

## 6. 정리한다 (AC-3)

**여기까지 해야 시험이 끝난다.**

```powershell
Remove-RestoredCluster
Invoke-Sql source postgres 'DROP DATABASE restore_drill WITH (FORCE)' -AllowSource
Assert-NothingLeft
```

인스턴스를 먼저 지우고, 다 지워지면 클러스터를 지운다. 인스턴스에 약 11분, 클러스터에 약 1분이 걸렸다. 창이 닫혔으면 다시 불러와 이어서 한다.

끝으로 원래 클러스터의 Terraform 설정이 그대로인지 본다. 자격 증명은 다시 내보낸다.

```powershell
aws configure export-credentials --format powershell | Out-String | Invoke-Expression
terraform -chdir=infra/nrag-aurora plan
Remove-Item Env:AWS_ACCESS_KEY_ID, Env:AWS_SECRET_ACCESS_KEY, Env:AWS_SESSION_TOKEN, Env:AWS_CREDENTIAL_EXPIRATION -ErrorAction Ignore
```

- **정상:** `인스턴스 삭제 완료`, `클러스터 삭제 완료`, `남은 리소스 없음. 원래 클러스터 설정 그대로`, `모두 끝났다`, `No changes.`
- **정리 예약:** 켜져 있는지도 본다. 시작할 때부터 없었으면 경고만 나온다. 꺼져 있거나 도중에 없어졌으면 멈춘다.
- **`state.xml`이 깨져 불러오기부터 막히면** [저장 파일이 깨졌을 때](aurora-restore.md#저장-파일이-깨졌을-때)대로 지운다.
- **`남은 것`이 나오면** 삭제 직후라 목록에 남았을 수 있다. 몇 분 뒤 `Assert-NothingLeft`만 다시 실행한다.
- 최종 스냅숏은 남기지 않는다. 원래 클러스터의 백업이 그대로 있고, 스냅숏은 지울 때까지 데이터와 요금이 남는다. 자동 백업도 함께 지운다.
- 다음 날 Cost Explorer에서 RDS 요금이 평소 수준인지 본다.

## 7. 걸린 시간을 적고 판단한다 (AC-2)

시각은 `%LOCALAPPDATA%\cs-restore\<owner>-restore-<날짜>\log.txt`에 있다.

**2026-12-28 stg 시험 기록(KST)**

| 단계 | 시작 | 끝 | 걸린 시간 | 메모 |
|---|---|---|---|---|
| 1 준비 확인 | 16:28:19 | 16:31:10 | 2분 51초 | |
| 2 시험 행과 대기 | 16:31:39 | 16:40:26 | 8분 47초 | 4분은 일부러 기다린 시간 |
| 3 클러스터 만들기 | 16:43:11 | 16:51:31 | 8분 20초 | 여기서 과금 시작 |
| 3 인스턴스 만들기 | 16:51:31 | 16:57:48 | 6분 17초 | 설정 확인 포함 |
| 3 접속과 `pg_cron` 확인 | 16:57:48 | 17:00:46 | 2분 58초 | |
| 4 행 비교 | 17:00:46 | 17:00:55 | 9초 | |
| 5 DB 하나 옮기기 | 17:00:55 | 17:02:23 | 1분 28초 | 옮기기는 17:02:19에 끝남 |
| 6 정리 | 17:10:31 | 17:22:55 | 12분 24초 | 복구 시간에는 넣지 않는다. 인스턴스 10분 48초, 클러스터 1분 1초 |

- **3단계부터 5단계까지:** 19분 12초.
- **첫 삭제 명령은 쓸 수 없었다.** 인스턴스까지 한 번에 지우는 `--delete-db-instances`가 AWS CLI 2.38.1에 없었다. 과금 전 검사(`New-RestoredCluster`)에서 거절되어 복원을 시작하기 전에 멈췄고, 인스턴스를 먼저 지우도록 `restore.ps1`을 고친 뒤 16:43:11에 시작했다.
- **17:02:23부터 17:10:31까지**는 시험이 끝난 것을 확인하고 정리를 시작하기까지의 시간이다. 이때도 과금됐다.

**판단 기준 [제안]:** 1영업일을 업무 시간 8시간으로 본다. MEG-329의 결정에는 시간 수가 없다.

- **통과:** 3단계를 시작해 5단계를 마칠 때까지 4시간 이하. 나머지 4시간은 손상 시각을 찾고, 값을 확인하고, 전환하는 데 쓴다.
- **다시 판단:** 4시간을 넘고 8시간 이하. 가장 오래 걸린 단계를 줄일 수 있는지 보고 사람이 정한다.
- **실패:** 8시간 초과. 데이터 이전을 시작하지 않는다.

시험 DB는 아주 작다. 원본 DB가 들어온 뒤에는 옮기는 시간이 늘어나므로 stg 연습에서 다시 잰다.

## 8. `db-backup.yml`을 끄는 기준

이 워크플로는 Supabase를 백업한다. 전환한 뒤 Supabase로 되돌릴 수 있는 2주 동안은 그대로 돌린다. 실제로 끄는 일은 Aurora 이전 9번 이슈에서 사람이 한다. 아래를 **모두** 만족하면 끈다.

- [ ] 전환일부터 14일이 지났고, 사람이 Supabase로 되돌리지 않기로 정해 기록했다.
- [ ] 이 시험에 통과했다.
- [ ] Aurora의 복구 가능 구간이 7일이다(`EarliestRestorableTime`이 약 7일 전, `LatestRestorableTime`이 약 5분 전).
- [ ] 전환 뒤의 AWS Backup 주간 백업이 2개 이상 `COMPLETED`다.
- [ ] 이미지 백업을 대신할 방법이 있다. 이 워크플로는 사전 이미지도 백업하는데 Aurora 백업에는 이미지가 없다.
- [ ] 끄기 직전에 한 번 수동으로 실행해 성공했다.

하나라도 빠지면 계속 돌린다. Supabase로 되돌렸다면 끄지 않는다.

**끄는 방법:** GitHub **Actions → DB Backup → Disable workflow**. 파일, 비밀값, S3 백업은 이때 지우지 않는다. S3 백업은 보관 기간을 정한 뒤 따로 지운다.

## 부록 A. 복원 때 이어지는 설정

2026-12-28에 공식 문서로 확인했다. 문서에서 분명한 답을 찾지 못한 항목은 같은 날 시험에서 본 값을 적었다. 한 번 본 결과이므로 다음에도 같다고 단정하지 않는다. `restore.ps1`이 모두 지정하거나 조회하고, 다르면 멈춘다.

| 설정 | 복원하면 | `restore.ps1`이 하는 일 |
|---|---|---|
| 인스턴스 | 생기지 않는다 ([시점 복구][pitr]) | writer 한 대를 만든다 |
| 클러스터 파라미터 그룹 | 이어지지 않는다. 기본 그룹이 붙는다 ([시점 복구][pitr]) | 기본 그룹을 일부러 쓴다. `pg_cron`은 `shared_preload_libraries`에 있어야 돈다([pg_cron][pgcron]) |
| 보안 그룹 | 이어지지 않는다. 기본 보안 그룹이 붙는다 ([CLI][cli]) | 원래 보안 그룹을 지정한다. DB 작업의 5432 규칙이 이 그룹만 허용한다 |
| 서브넷 그룹, 용량 범위 | 생략했을 때의 값은 미확인 ([CLI][cli]) | 원래 서브넷 그룹과 0.5~2 ACU를 지정한다 |
| 저장 암호화 | 이어진다. 원래 KMS 키를 쓴다 ([CLI][cli]) | 같은지 조회한다 |
| 엔진 버전 | 시험에서 원래와 같은 17.9였다. 정하는 옵션은 없다 ([CLI][cli]) | 같은지 조회한다 |
| Data API | 시험에서 꺼져 있었다. 따로 켤 수 있다 ([Data API][dataapi]) | 꺼져 있으면 켠다 |
| 관리형 마스터 비밀번호 | 시험에서 없었다. 따로 켤 수 있다 ([비밀번호 관리][secret]) | 없으면 켠다. 원래 시크릿과 같으면 멈춘다 |
| 삭제 보호 | 이어지지 않는다. 꺼진다 ([CLI][cli]) | 끈 채로 둔다 |
| 백업 보존 기간 | 이어진다 ([시점 복구][pitr]) | 1일로 줄인다. 1일이면 요금이 없다([백업 요금][backupcost]) |
| 연장 지원 | 정하지 않으면 유료 연장 지원에 등록된다 ([CLI][cli]) | 등록하지 않는 값을 지정한다 |
| 태그 | 정하지 않으면 원래 태그가 붙는다 ([시점 복구][pitr]) | `Owner`와 `Purpose`를 지정한다 |

**기본 파라미터 그룹의 값은 조회만으로 확정할 수 없다.** 2026-12-28 조회에서 `password_encryption`은 이름만 있고 값이 없었다(`None`). `None`은 API가 값을 주지 않았다는 뜻일 뿐이라 어느 방식인지 알 수 없다. AWS 문서는 14 이상의 기본값이 `scram-sha-256`이라고 적었다([문서][scram]). Data API는 이 방식만 받는다([제한][dataapilimit]). 이 조회는 결과가 여러 페이지로 나뉘므로 `restore.ps1`은 모든 페이지를 합쳐 `pg_cron`을 찾는다. 두 값 모두 인스턴스가 뜬 뒤 **가장 먼저** Data API로 접속해 실제 값을 확인한다. 2026-12-28 시험에서는 `password_encryption`이 `scram-sha-256`이었고, 라이브러리에 `pg_cron`이 없었다.

**그 밖의 미확인**

- 정리 예약을 끄고 켜는 `UPDATE cron.job`이 되는지. 2026-12-28 stg 조회(Aurora 17.9, pg_cron 1.6)에서 마스터에게 권한이 있는 것까지만 확인했다. `cron.alter_job`은 `rdsadmin`만 실행할 수 있어 쓰지 않는다. 이 시험에는 없는 단계이므로 손상 절차를 stg로 연습할 때 확인한다.
- Data API가 `DROP DATABASE … WITH (FORCE)`를 받는지. 시험 DB는 지워졌지만 `log.txt`에는 어떤 문장으로 지웠는지 남지 않는다. 거절되면 `WITH (FORCE)`를 빼고, 접속이 끊긴 뒤 다시 한다.
- RDS가 관리하는 시크릿에 태그를 달 수 있는지. 실패해도 경고만 하고 계속하며, `log.txt`에는 남지 않는다.
- `pg_dump`와 `pg_restore`가 앱의 표 26개에서도 정해 둔 역할의 권한만으로 되는지. 표 하나짜리 시험 DB에서는 됐다.
- 시험의 실제 청구액. 과금을 시작해 정리를 마칠 때까지 약 40분이었다. 다음 날 Cost Explorer에서 본다.

## 부록 B. 비용 계산

서울 리전 공개 가격표로 계산했다(조회일 2026-12-28, 세금 제외, 단위 USD). 한 달은 730시간, 저장 공간은 넉넉히 10GB로 가정했다. 실제 크기는 약 62MB다.

| 항목 | 단가 | 예상: 3시간, 0.5 ACU | 최댓값: 8시간, 2 ACU |
|---|---|---|---|
| ACU ([RDS][price-rds]) | ACU 시간당 0.20 | 0.5 × 3 × 0.20 = 0.30 | 2 × 8 × 0.20 = 3.20 |
| 저장 공간 ([RDS][price-rds]) | GB당 월 0.12 | 10 × 0.12 × 3 ÷ 730 = 0.005 | 10 × 0.12 × 8 ÷ 730 = 0.013 |
| I/O ([RDS][price-rds]) | 100만 건당 0.24 | 10만 건 = 0.024 | 100만 건 = 0.24 |
| 시크릿 ([Secrets Manager][price-sm]) | 1개당 월 0.40 | 0.40 × 3 ÷ 730 = 0.002 | 0.40 × 8 ÷ 730 = 0.004 |
| 작업 ([Fargate][price-ecs], [IPv4][price-vpc]) | 0.25 vCPU, 0.5GB, IP 1개에 시간당 0.0192 | 20분 = 0.006 | 1시간 = 0.019 |
| 원래 클러스터가 더 쓰는 ACU | ACU 시간당 0.20 | 0 | 1.5 × 1 × 0.20 = 0.30 |
| **합계** | | **약 0.34** | **약 3.78** |

- 켜져 있는 동안 시간당 약 0.10(0.5 ACU)~0.40(2 ACU)이다. 3시간은 시험 전에 넉넉히 잡은 **추정**이다. 실제로는 약 40분 만에 정리까지 끝났다.
- **잊고 지우지 않으면** 하루 2.40 + 저장 0.04 + 시크릿 0.01 = 약 2.45다. 2 ACU면 약 9.65다. 30일이면 약 74~290이다.
- 인스턴스만 지우고 클러스터를 남기면 저장 공간과 시크릿으로 하루 약 0.05가 든다.
- Fargate 단가는 vCPU 시간당 0.04656, GB 시간당 0.00511이고 공인 IPv4는 시간당 0.005다. Data API 호출은 100번에 0.0001 미만이라 뺐다.

[pitr]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-pitr.html
[cli]: https://docs.aws.amazon.com/cli/latest/reference/rds/restore-db-cluster-to-point-in-time.html
[dataapi]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/data-api.enabling.html
[dataapilimit]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/data-api.limitations.html
[scram]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/PostgreSQL_Password_Encryption_configuration.html
[secret]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-secrets-manager.html
[backup]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Backups.html
[backupcost]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-storage-backup.html
[pgcron]: https://github.com/citusdata/pg_cron
[price-rds]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/ap-northeast-2/index.csv
[price-sm]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSSecretsManager/current/ap-northeast-2/index.csv
[price-ecs]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonECS/current/ap-northeast-2/index.csv
[price-vpc]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/ap-northeast-2/index.csv
