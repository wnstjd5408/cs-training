# Aurora 데이터가 손상됐을 때

**위에서 아래로 따라 한다.** 원본 DB `cs_<env>`가 Aurora로 옮겨 간 뒤에 쓰는 절차다. 복원 시험은 [복원 시험](aurora-restore-drill.md)을 따른다.

> **일부만 실제로 해 봤다(MEG-366).** 2026-12-28에 stg에서 [복원 시험](aurora-restore-drill.md)을 했다. 그 시험은 사람의 승인을 받아 AI 세션이 실행했다. 운영에 쓰기 전에 이 절차를 stg로 한 번 연습한다. 실제 손상 때는 사람이 실행한다.
>
> - **확인한 것:** 새 클러스터로 복원하기(3단계), DB 하나를 옮기는 작업(5단계의 `Invoke-DbCopy`. 복원한 클러스터 안의 작은 시험 DB로만), 지우기(7단계).
> - **해 보지 않은 것:** `Stop-App`과 `Start-App`, `Set-PurgeSchedule`, `Sync-RestoredPassword`, 원래 클러스터로 옮기기, `Switch-RestoredDb`. 가짜 응답으로만 확인했다. 실제 데이터 양에서 걸리는 시간도 모른다.

**하는 일:** 시점 복구는 DB 하나가 아니라 클러스터 전체를 새 클러스터로 만든다. 그래서 새 클러스터를 만들고, 필요한 DB 하나만 원래 클러스터로 옮긴 뒤, 새 클러스터를 지운다.

**잃는 것:** 정한 시각 뒤에 `cs_<env>`에 쌓인 모든 기록. 손상된 DB는 이름을 바꿔 남겨 두므로 필요한 행은 나중에 찾을 수 있다.

**지켜야 할 것:** 3단계를 실행했으면 **어떤 이유로 멈춰도 그날 안에 7단계(지우기)까지 끝낸다.** 복원한 클러스터에는 요금 경보가 없고, 하루에 약 2.45~9.65달러가 든다.

## 1. 준비한다

PowerShell 7.4 이상의 새 창을 저장소 루트에서 연다. `<env>`에는 손상된 환경(`stg`나 `prd`)을 넣는다. 날짜는 시작한 날이고, 날이 바뀌어도 같은 값을 쓴다.

**준비물:** `aws login`으로 로그인한 프로필. `infra/nrag-aurora`와 `infra/db-job` **둘 다** `terraform init`이 되어 있어야 한다. 불러올 때 두 폴더의 출력을 읽는다.

```powershell
$env:AWS_PROFILE = '<프로필>'
aws configure export-credentials --format powershell | Out-String | Invoke-Expression
. ./infra/nrag-db/restore.ps1 -Owner <owner> -Environment <env> -Date <yyyymmdd>
Remove-Item Env:AWS_ACCESS_KEY_ID, Env:AWS_SECRET_ACCESS_KEY, Env:AWS_SESSION_TOKEN, Env:AWS_CREDENTIAL_EXPIRATION -ErrorAction Ignore
Save-SourceState
```

내보낸 자격 증명은 약 15분 뒤 만료되므로 불러올 때 terraform에만 쓰고 바로 지운다. 지우지 않으면 aws CLI도 `AWS_PROFILE` 대신 이 값을 써서 복원 도중에 만료된다.

- **정상:** `준비: 환경 <env>, …`와 `원래 클러스터의 설정을 저장했다. 정리 예약: …`이 나온다.
- **창을 닫았으면** `Save-SourceState`를 뺀 네 줄을 **같은 환경으로** 다시 실행하고 멈춘 단계부터 이어서 한다. 정한 시각과 비교 값은 이 PC에 저장돼 있다. 환경이 다르면 `이 날짜의 복원은 … 환경으로 시작했다`로 멈춘다.
- **멈출 조건:** 오류가 나온다. 로그인한 계정과 두 폴더의 `terraform init`을 확인한다.
- 손상된 지 7일이 넘었으면 이 절차로 할 수 없다. 맨 아래 "다른 상황"을 본다.

## 2. 더 나빠지지 않게 멈추고 시각을 정한다

점검 모드(MEG-356)가 있으면 먼저 켠다. 복구가 끝날 때까지 이 환경에 배포하지 않는다.

```powershell
Stop-App
Set-PurgeSchedule -Active $false
```

- **정상:** `앱을 멈췄다. 원래 대수: N`, `정리 예약: 꺼짐`.
- **예약도 끄는 까닭:** 매일 03:00(KST)에 7일 지난 대화를 지운다. 손상 원인이 이 예약이면 복구한 뒤에 또 지운다.
- **`정리 예약이 없다`가 나오면** 1단계에서 `정리 예약: 없음`이었는지 본다. 원래 없었으면 끌 것이 없으므로 계속한다.
- **예약을 끄지 못하면** 예약을 지운다. 이때는 6단계에서 `db/migrations/cluster/02_purge_schedule.sql`을 `infra/README.md`의 방법으로 다시 적용한다.

  ```powershell
  Invoke-Sql source postgres "SELECT cron.unschedule('agent-purge-expired-$e')" -AllowSource
  ```

- **원래 대수가 비어 있으면** ECS 콘솔에서 평소 대수를 확인하고 `Set-RestoreState AppCount <대수>`로 저장한다.

이제 손상 직전의 시각을 찾는다. 배포와 마이그레이션 시각, 앱 로그, 표의 `updated_at`을 본다. **사람이 정한 시각을 UTC로 넣는다.** 모르겠으면 넉넉히 앞선 시각으로 복원해 확인한다.

```powershell
Set-RestoreTime '<2026-12-30T05:10:00Z 꼴>'
```

## 3. 새 클러스터로 복원한다

**지금부터 과금된다.** 지울 시각을 달력 알림으로 먼저 잡는다.

```powershell
New-RestoredCluster
```

클러스터와 인스턴스를 만들고, 설정과 접속을 확인하고, `pg_cron`이 멈춰 있는지까지 본다. 원래 클러스터는 읽기만 한다.

- **정상:** 마지막에 `복원한 클러스터 준비 완료`가 나온다.
- **중간에 멈췄으면** 원인을 고치고 같은 명령을 다시 실행한다. 이미 만든 것은 이어서 쓴다. 고칠 수 없으면 7단계로 가서 지운다.
- **`원래 클러스터의 마스터 시크릿을 함께 쓰고 있다`가 나오면** 클러스터를 지우지 않는다. 관리형 시크릿은 클러스터를 지울 때 함께 지워진다([문서][secret]). `Remove-RestoredInstance`로 인스턴스만 지워 ACU 요금을 멈추고 AWS 지원에 묻는다.
- **`pg_cron이 돌 수 있다`가 나오면** 복원한 대화가 이미 지워졌을 수 있다. `Remove-RestoredCluster`로 지우고 이 단계를 다시 한다.

## 4. 복원한 값을 확인한다

손상됐던 데이터를 복원한 DB에서 직접 조회하고, 표마다 행 수와 체크섬을 저장한다.

```powershell
Invoke-Sql restored "cs_$e" '<확인할 SELECT 문>'
Set-RestoreState Good (Get-DbVerify restored)
Get-RestoreState Good
```

- **정상:** 손상되지 않은 값이 보이고, 표마다 행 수와 체크섬이 나온다.
- **작업이 비밀번호 때문에 실패하면** 정한 시각 뒤에 비밀번호를 바꾼 것이다. 복원한 DB의 비밀번호는 그 시각의 값으로 돌아가 있다. `Sync-RestoredPassword`로 복원한 클러스터만 지금 시크릿에 맞춘다. 공용 PC에서는 실행하지 않는다.
- **멈출 조건:** 여기에도 손상된 값이 있다. `Remove-RestoredCluster`로 지우고, 더 이른 시각을 `Set-RestoreTime`으로 정해 3단계부터 다시 한다.

## 5. 원래 클러스터의 새 DB로 옮긴다

손상된 DB에 덮어쓰지 않고 옆에 `cs_<env>_restored`를 만든다. 접속 권한은 덤프에 들어 있지 않아 따로 준다.

```powershell
. {
  $new = "cs_${e}_restored"
  Invoke-Sql source postgres "CREATE DATABASE $new OWNER cs_owner_$e" -AllowSource
  Invoke-Sql source postgres "REVOKE CONNECT, TEMPORARY ON DATABASE $new FROM PUBLIC" -AllowSource
  Invoke-Sql source postgres "GRANT CONNECT ON DATABASE $new TO cs_authenticator_$e, cs_backup_$e" -AllowSource
  Invoke-DbCopy -FromDb "cs_$e" -To source -ToDb $new
}
```

- **정상:** `덤프 완료`, `넣기 완료`, `옮기기 완료`.
- **앞 작업이 아직 돌고 있으면** 아래 블록의 첫 줄에서 멈춘다. 끝나기를 기다린다. 끝나지 않으면 오류에 나온 `aws ecs stop-task` 명령으로 멈춘다. 넣기는 트랜잭션 하나라 중간에 멈춰도 일부 행만 남지 않는다.
- **실패했거나 기다리는 중에 창이 닫혔으면** 새 DB를 지우고 위 블록을 다시 실행한다. 앱이 쓰던 DB는 그대로다. 끝까지 지켜보지 못한 옮기기는 6단계가 받지 않는다.

  ```powershell
  . {
    Assert-NoCopyRunning
    Clear-RestoreState Copied
    Invoke-Sql source postgres "DROP DATABASE cs_${e}_restored" -AllowSource
  }
  ```

## 6. 전환하고 앱을 켠다

**사람이 승인한 뒤에 한다.** 손상된 DB는 `cs_<env>_damaged`로, 새 DB는 `cs_<env>`로 이름을 바꾸고 4단계의 값과 비교한다.

```powershell
Switch-RestoredDb
```

- **정상:** `전환 확인: 표 N개가 복원한 값과 같다`.
- **중간에 멈췄으면** 원인을 고치고 다시 실행한다. 남은 이름 바꾸기와 비교부터 이어서 한다.
- **`옮기기가 끝난 기록이 없다`가 나오면** 이름은 바뀌지 않았다. 5단계의 지우는 블록부터 다시 한다.
- **멈출 조건:** `복원한 값과 다르다`. 앱을 켜지 않는다.
- **되돌리려면** 앱을 켜기 전에 한다. 켠 뒤에 되돌리면 그 사이의 기록을 잃는다.

  ```powershell
  . {
    Invoke-Sql source postgres "ALTER DATABASE cs_$e RENAME TO cs_${e}_restored" -AllowSource
    Invoke-Sql source postgres "ALTER DATABASE cs_${e}_damaged RENAME TO cs_$e" -AllowSource
  }
  ```

전환을 확인했으면 앱을 켠다.

```powershell
Start-App
```

점검 모드를 끄고 로그인, 노트, 즐겨찾기, 퀴즈를 확인한다.

**정리 예약을 다시 켠다.** 손상 원인이 이 예약이었으면 원인을 고친 뒤에 켠다. 예약은 DB 이름으로 연결되므로 새 DB에 적용된다. 켜지 않으면 7일 지난 대화가 지워지지 않고 쌓인다. 1단계에서 `정리 예약: 없음`이었으면 건너뛴다.

```powershell
Set-PurgeSchedule -Active $true
```

## 7. 복원한 클러스터를 지운다

```powershell
Remove-RestoredCluster
Assert-NothingLeft
```

인스턴스를 먼저 지우고, 다 지워지면 클러스터를 지운다. 시험에서는 인스턴스에 약 11분, 클러스터에 약 1분이 걸렸다. 창이 닫혔으면 다시 불러와 같은 명령을 실행하면 이어서 지운다.

- **정상:** `인스턴스 삭제 완료`, `클러스터 삭제 완료`, `남은 리소스 없음. 원래 클러스터 설정 그대로`, `모두 끝났다`. 정리 예약과 앱을 다시 켰는지도 함께 본다.
- **`정리 예약이 꺼짐이다`가 나오면** 리소스는 다 지워졌다. 6단계의 예약 켜기를 하고 `Assert-NothingLeft`를 다시 실행한다. 손상 원인이라 아직 켤 수 없으면 이슈에 남기고, 고친 뒤에 한다.
- **옮기기 작업이 돌고 있어 지우지 못하면** 오류에 나온 `aws ecs stop-task` 명령으로 멈추고 다시 한다. 그동안에도 요금이 나간다.
- **`state.xml`이 깨져 불러오기부터 막히면** 아래 "저장 파일이 깨졌을 때"대로 지운다.
- **`남은 것`이 나오면** 삭제 직후라 목록에 남았을 수 있다. 몇 분 뒤 `Assert-NothingLeft`만 다시 실행한다.
- 최종 스냅숏은 남기지 않는다. 원래 클러스터의 백업이 그대로 있고, 스냅숏은 지울 때까지 요금이 남는다.
- `cs_<env>_damaged`는 바로 지우지 않는다. 필요한 행이 없는지 보고 사람이 삭제를 정한다.
- 손상 원인을 고친다. 고치지 않으면 같은 일이 반복된다.

### 저장 파일이 깨졌을 때

저장 도중 PC가 꺼지면 생길 수 있다. 파일을 지우지 말고 이름을 바꾼 뒤, **같은 환경과 날짜로** 다시 불러와 지운다. 날짜를 바꾸면 다른 클러스터 이름을 찾으므로 지울 수 없다.

```powershell
Rename-Item "$env:LOCALAPPDATA\cs-restore\<owner>-restore-<yyyymmdd>\state.xml" state-broken.xml
. ./infra/nrag-db/restore.ps1 -Owner <owner> -Environment <env> -Date <yyyymmdd>
Remove-RestoredCluster
Save-SourceState
Assert-NothingLeft
```

- 새 창이면 둘째 줄(불러오기)의 앞뒤에 1단계의 자격 증명 줄도 함께 실행한다.
- 저장한 값이 없어 **시작할 때와 비교하는 검사는 되지 않는다.** 원래 클러스터의 설정은 `infra/nrag-aurora`의 `terraform plan`이 `No changes.`인지로 확인한다.
- 앱을 멈춘 상태였으면 켜졌는지 직접 본다. 원래 대수는 같은 폴더의 `log.txt`나 `state-broken.xml`에서 찾는다.

## 다른 상황

- **7일이 지났다:** AWS Backup의 주간 백업(볼트 `<owner>-nrag-aurora-weekly`)으로 복원한다. Aurora는 이 백업을 수동 스냅숏으로 다루므로([문서][backupcost]) 사람의 권한으로 `restore-db-cluster-from-snapshot`을 쓸 수 있을 것으로 보지만 **미확인**이다. 백업 역할에는 복원 권한이 없다. 이 명령은 정하지 않은 엔진 버전, 네트워크, 파라미터 그룹에 기본값을 붙이므로([문서][snapshot]) `restore.ps1`의 복원 명령과 같은 값을 직접 지정한다.
- **클러스터가 통째로 없어졌다:** 이 문서로는 복구할 수 없다. 앱, 동기화, Terraform이 클러스터 이름을 가리키므로 같은 이름으로 복원하는 절차가 따로 필요하다.

## 부록: 원래 클러스터를 지키는 방법

공통 함수는 `infra/nrag-db/restore.ps1`에 있다.

- **만들기, 설정 바꾸기, 지우기:** 이름이 `<owner>-restore-<날짜>` 꼴이 아니면 멈춘다. 복원 명령에서 원래 클러스터는 읽을 대상으로만 들어간다.
- **환경:** 처음 불러온 환경을 저장해 두고, 하던 일이 있는데 다른 환경으로 불러오면 멈춘다.
- **지우기:** `Purpose=restore` 태그가 없거나 원래 클러스터의 시크릿을 함께 쓰면 거부한다. 원래 클러스터에는 삭제 보호도 켜져 있다.
- **SQL:** 원래 클러스터로 보내려면 `-AllowSource`를 직접 붙여야 한다. 시험용 DB만 예외다.
- **마지막 확인:** 시작할 때 저장한 원래 클러스터의 설정과 비교한다.

[secret]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-secrets-manager.html
[backupcost]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-storage-backup.html
[snapshot]: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-restore-snapshot.html
