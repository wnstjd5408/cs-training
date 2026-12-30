# AI 호출 인증과 Bedrock API 키 운영

백엔드가 Amazon Bedrock을 부를 때 쓰는 인증 방식과, 대체 경로인 장기 API 키의 발급·교체·정리 절차다. 코드는 `backend/app/bedrock.py`다. 계정 ID·역할 ARN·키 값은 이 문서에 적지 않는다.

## 방식

| `AI_AUTH_MODE` | 동작 | 언제 쓰나 |
|---|---|---|
| `oidc` (기본) | 요청의 Vercel OIDC 토큰을 STS 임시 자격증명으로 바꿔 SigV4로 서명한다. 필요한 값: `AWS_ROLE_ARN` | 평소 |
| `api_key` | 환경변수 `AWS_BEARER_TOKEN_BEDROCK`의 장기 API 키를 Bearer로 보낸다 | OIDC가 막혔을 때만 |
| `task_role` | 실행 환경의 AWS 자격증명(ECS 태스크 역할)으로 SigV4 서명한다. 요청 토큰과 `AWS_ROLE_ARN`이 필요 없다 | AWS(ECS)에서 실행할 때(MEG-340) |

세 방식의 호출 코드와 결과 형식은 같다. 노트 의미 검색은 `oidc`와 `task_role`에서만 AWS를 부른다. 장기 키는 AWS가 탐색용으로 안내하므로 대체 경로로만 둔다. 키를 켜 두는 기간이 길수록 노출 위험이 커진다.

### `task_role` (MEG-340)

- `APP_ENV`가 `stg`·`prd`면 `oidc`(비워 둔 기본값 포함)로는 앱이 시작하지 않는다. 요청에 Vercel 토큰이 없어 모든 AI 호출이 실패하기 때문이다.
- 자격증명은 boto3의 기본 순서로 찾는다. `AWS_ACCESS_KEY_ID` 같은 환경변수가 있으면 태스크 역할보다 먼저 쓰이므로 ECS 태스크에 넣지 않는다.
- 한 번 읽은 자격증명은 다시 쓰고, 만료가 가까우면 boto3가 새로 받는다.
- 조회가 실패하면 AI를 부르지 않은 것이므로 비용 예약을 푼다. 로그에는 `step=credentials`와 오류 코드만 남는다. boto3가 남기는 갱신 실패 경고에서는 응답 원문을 뺀다. 원문에는 역할 ARN이 있을 수 있다.
- 조회는 한 번에 하나만 하고 다른 요청은 최대 4초 기다린다(`LookupBusy`). 기다리던 조회가 실패하면 함께 실패한다(`LookupFailed`). 그 뒤에 온 요청은 새로 조회한다. 자격증명 주소가 느릴 때 AI와 무관한 요청까지 멈추지 않게 하려는 것이다.
- 로컬의 가짜 자격증명 주소로만 확인했다. 실제 ECS 태스크 역할로는 아직 확인하지 않았다.

## 배포 환경 제한 (MEG-120)

AI는 운영(`VERCEL_ENV=production`), staging 브랜치의 Preview(`VERCEL_ENV=preview`·`VERCEL_GIT_COMMIT_REF=staging`, `VERCEL_TARGET_ENV`가 있으면 `preview`), `vercel dev`(`development`), Vercel 밖의 로컬(`VERCEL`·`VERCEL_ENV` 없음)에서만 부른다. PR 미리보기 같은 다른 Preview, 사용자 지정 환경, Vercel 위인데 `VERCEL_ENV`가 없거나 모르는 값인 경우에는 모든 인증 방식이 AWS에 요청하기 전에 `AiCallError("environment", "BlockedEnvironment")`로 막는다(`ai_allowed_in_environment`, `is_staging_preview`). 이 값들은 Vercel 시스템 환경변수로 런타임에 들어온다(프로젝트 설정의 시스템 환경변수 노출이 켜져 있어야 한다).

Vercel OIDC 토큰의 `sub`에는 브랜치가 없어 Preview 역할을 staging과 PR 미리보기가 함께 맡을 수 있기 때문이다. 이 검사는 앱 안의 장치라서, PR 코드가 STS를 직접 부르는 경우는 막지 못한다. 역할·한계는 `infra/README.md`의 "Vercel OIDC 역할" 절에 있다.

**배포 런타임 확인 기록:** staging에서 실제 OIDC 토큰 → STS → Bedrock 경로는 2026-10-30에 임시 확인 API로 한 번 확인했고(MEG-118), 그 API는 확인 뒤 지웠다(MEG-121). Production은 아직 미검증이며 MEG-21 출시 때 확인한다.

## 키 규칙

- 만료는 **30일**로 발급한다. 상한 90일은 IAM 조건 `iam:ServiceSpecificCredentialAgeDays`로 건다. 최소 만료는 1일이다.
- 키는 IAM 사용자 하나에 묶인다. 사용자당 최대 2개가 동시에 활성이어서 교체 때 겹쳐 쓸 수 있다.
- 권한은 `AmazonBedrockLimitedAccess` 대신 인라인 정책으로 좁힌다. `bedrock:InvokeModel`(추론 프로필·리전 모델·글로벌 모델 3문장, 조건 `aws:RequestedRegion`·`bedrock:InferenceProfileArn`)과 `bedrock:CallWithBearerToken`이 필요하다. 뒤의 것을 빼면 `AccessDeniedException`이 난다(2026-10-22 시험).
- 장기 키는 만든 리전에서만 쓸 수 있다. 호출 리전과 같은 리전에서 만든다.
- 키 값은 화면·로그·이슈·PR에 쓰지 않는다. 환경변수(로컬은 git이 무시하는 `backend/.env`, 배포는 Vercel 환경변수)로만 둔다.

## 발급

1. IAM 사용자와 인라인 정책을 만든다. 정책은 위 규칙의 4문장이다.
2. 키를 만든다. 응답에 키 값이 한 번만 나오므로 화면에 출력하지 말고 파일로 받는다.
   ```powershell
   aws iam create-service-specific-credential --user-name <사용자> --service-name bedrock.amazonaws.com --credential-age-days 30 --region <리전> --output json | Out-File -Encoding ascii "$env:TEMP\bedrock-key.json"
   ```
3. 파일의 응답 필드 중 `ServiceCredentialSecret`이 키 값이다. 환경변수에 옮기고 임시 파일을 지운다.
4. 합성 텍스트로 호출해 `pong` 같은 짧은 응답이 오는지 확인한다.

## 교체 (겹침 7일)

1. 만료 7일 전에 새 키를 발급한다. 옛 키는 그대로 둔다.
2. 앱의 환경변수를 새 키로 바꾸고 배포한 뒤 호출이 되는지 확인한다.
3. 겹침 7일 동안 옛 키를 `Inactive`로 두고 문제가 없는지 본다. 문제가 생기면 `Active`로 되돌린다.
   ```
   aws iam update-service-specific-credential --user-name <사용자> --service-specific-credential-id <ID> --status Inactive
   ```
4. 문제가 없으면 옛 키를 삭제한다.
   ```
   aws iam delete-service-specific-credential --user-name <사용자> --service-specific-credential-id <ID>
   ```
5. 유출이 의심되면 만료 전 키는 `reset-service-specific-credential`로 새 값을 받는다. 이미 만료됐으면 삭제하고 새로 만든다.

만료 알림 기능은 없다. 만료일은 `list-service-specific-credentials`의 `ExpirationDate`로 확인하고 일정에 적어 둔다.

## 평소 상태

- OIDC가 동작하는 동안 대체 키는 두지 않는다. 남겨야 하면 `Inactive`로 둔다. `Active` 키는 대체 경로를 쓰는 기간에만 있다.
- 2026-10-26 확인: 계정에 Bedrock 서비스 전용 자격증명이 없다. MEG-44 시험 키는 정리됐다.
- 키 발급(`CreateServiceSpecificCredential`)은 감사 로그(CloudTrail)에 남는다. 이 이벤트의 알림 규칙은 MEG-99에서 추가한다.

## 대체 경로를 다시 켤 때

1. 남은 키가 있는지 본다.
   ```
   aws iam list-service-specific-credentials --user-name <사용자> --service-name bedrock.amazonaws.com
   ```
2. `Inactive` 키가 있고 `ExpirationDate`가 지나지 않았으면 `Active`로 바꾼다.
   ```
   aws iam update-service-specific-credential --user-name <사용자> --service-specific-credential-id <ID> --status Active
   ```
   키가 없거나 만료됐으면 위 "발급" 절차를 IAM 사용자·인라인 정책부터 따른다.
3. 배포 환경변수 `AWS_BEARER_TOKEN_BEDROCK`에 키 값을 넣고 `AI_AUTH_MODE`를 `api_key`로 바꿔 배포한다.
4. 합성 텍스트로 호출해 짧은 응답이 오는지 확인한다. 켠 날짜와 이유를 작업 이슈에 남긴다.
5. OIDC가 복구되면 `AI_AUTH_MODE`를 `oidc`로 되돌려 배포하고, 환경변수의 키를 비운 뒤 키를 `Inactive`로 바꾼다. 다시 쓸 계획이 없으면 아래 "대체 경로를 끌 때" 순서로 정리한다.

## 대체 경로를 끌 때

키(`Inactive` 후 삭제), 인라인 정책, IAM 사용자를 이 순서로 지우고 환경변수의 키를 비운다.

## 알려진 함정

- `AWS_BEARER_TOKEN_BEDROCK`이 환경에 있으면 boto3는 SigV4 자격증명을 명시해도 Bearer를 우선한다. `oidc`·`task_role` 모드는 코드에서 서명 방식을 `v4`로 고정해 이 영향을 막는다(테스트로 확인).
- `.env.example`의 빈 값은 설정하지 않은 것으로 본다.

## 확인하지 않은 것

- 만료된 키가 어떤 오류 코드로 실패하는지. 최소 만료가 1일이라 시험하지 못했다. 무효(가짜) 키는 `AccessDeniedException`이다.
- 발급한 키의 만료일을 나중에 바꾸는 방법(문서에서 찾지 못했다).
- 회사 계정 정책(SCP)이 장기 키 생성을 막는 경우의 동작. 이번 계정에서는 막지 않았다.
