# 공개 저장소라서 계정·도메인·금액처럼 공개하지 않을 값은 terraform.tfvars(커밋 안 함)로만 넘긴다.
# 설계: MEG-302 분할안 v4(1절, 2절 6·7·13번, 3-1절 5번). 사람 결정 2026-12-17·18.

variable "owner" {
  description = "공용 실습 계정의 리소스 주인. 이메일 @ 앞부분. infra/의 owner와 같은 값을 쓴다."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.owner))
    error_message = "owner는 소문자로 시작하고 소문자·숫자·하이픈만 쓴다."
  }

  # ALB·대상 그룹 이름(<owner>-cs-app, <owner>-cs-<env>)은 32자까지다.
  validation {
    condition     = length(var.owner) <= 25
    error_message = "owner는 25자 이하로 쓴다. ALB 이름이 32자를 넘는다."
  }
}

variable "home_region" {
  description = "앱·ALB·ECR·시크릿을 만드는 리전. 검색용 Aurora VPC와 같은 리전이어야 한다."
  type        = string
  default     = "ap-northeast-2"
}

# 사람 결정(2026-12-18): 공통 기반과 stg를 먼저 만든다. prd는 따로 승인받은 뒤 ["stg", "prd"]로 바꿔 적용한다.
variable "environments" {
  description = "만들 앱 환경. 기본은 stg만이다."
  type        = list(string)
  default     = ["stg"]

  validation {
    condition     = length(var.environments) > 0 && length(distinct(var.environments)) == length(var.environments) && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd 중에서 겹치지 않게 고른다."
  }
}

# 다른 등록업체에서 산 도메인. 네임서버를 이 폴더가 만드는 Route 53 호스팅 영역으로 넘긴다(README "앱 기반").
variable "domain_name" {
  description = "서비스 도메인(예: example.click). prd는 이 주소, stg는 stg.<도메인>이다. 커밋하지 않는다."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.domain_name))
    error_message = "domain_name은 소문자 도메인 이름만 쓴다(https://, 끝의 점, 대문자 없이)."
  }
}

# 검색용 Aurora VPC(infra/nrag-aurora, 10.86.0.0/16). DB 서브넷은 10.86.0.0/24·10.86.1.0/24를 쓴다.
variable "alb_subnet_cidrs" {
  description = "ALB용 공개 서브넷 대역(가용 영역마다 하나, 2개)"
  type        = list(string)
  default     = ["10.86.10.0/24", "10.86.11.0/24"]

  validation {
    condition     = length(var.alb_subnet_cidrs) == 2 && alltrue([for c in var.alb_subnet_cidrs : can(cidrhost(c, 0))])
    error_message = "ALB는 가용 영역 두 곳의 서브넷이 필요하다. 대역 2개를 준다."
  }
}

variable "app_subnet_cidrs" {
  description = "앱 태스크용 공개 서브넷 대역(가용 영역마다 하나, 2개). ALB 서브넷과 나눈다(사람 결정 3)."
  type        = list(string)
  default     = ["10.86.20.0/24", "10.86.21.0/24"]

  validation {
    condition     = length(var.app_subnet_cidrs) == 2 && alltrue([for c in var.app_subnet_cidrs : can(cidrhost(c, 0))])
    error_message = "앱 서브넷 대역 2개를 준다."
  }
}

# stg와 prd는 같은 크기로 둔다(사람 결정 2026-12-18: 출시 전 E2E를 stg에서 하므로 stg가 prd와 같아야 한다).
variable "task_cpu" {
  description = "태스크 CPU 단위(nginx와 FastAPI 합계). 모든 환경에 같은 값을 쓴다."
  type        = number
  default     = 512
}

variable "task_memory" {
  description = "태스크 메모리(MiB). 모든 환경에 같은 값을 쓴다."
  type        = number
  default     = 1024
}

variable "log_retention_days" {
  description = "앱 로그 보관 일수(분할안 2절 8번)"
  type        = number
  default     = 30
}

variable "ecr_keep_images" {
  description = "저장소마다 남길 이미지 수. 되돌릴 수 있는 2주 동안의 배포가 들어가야 한다."
  type        = number
  default     = 30

  validation {
    condition     = var.ecr_keep_images >= 10
    error_message = "되돌리기에 쓸 이미지를 남기려면 10개 이상으로 둔다."
  }
}

variable "github_subject_repository" {
  description = "배포 워크플로를 실행할 GitHub 저장소의 sub 클레임 표기(owner@ID/name@ID). infra/nrag-sync와 같다."
  type        = string
  default     = "wnstjd5408@73061276/cs-training@1421732974"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+@[0-9]+/[A-Za-z0-9_.-]+@[0-9]+$", var.github_subject_repository))
    error_message = "owner@ID/name@ID 형식만 허용한다(와일드카드 금지)."
  }
}

variable "bedrock_region" {
  description = "생성 모델을 부르는 리전. infra/vercel-oidc의 같은 변수, 앱 BEDROCK_REGION과 같아야 한다."
  type        = string
  default     = "ap-northeast-1"
}

variable "bedrock_model_id" {
  description = "기반 모델 ID. 앱 BEDROCK_MODEL_ID는 앞에 global.을 붙인 글로벌 추론 프로필 ID다."
  type        = string
  default     = "openai.gpt-6-luna"
}

variable "nrag_embedding_model_id" {
  description = "노트 의미 검색의 질문 임베딩 모델. infra/vercel-oidc·nrag-sync와 같아야 한다."
  type        = string
  default     = "amazon.titan-embed-text-v2:0"
}

# 환경마다 다르고 비밀이 아닌 백엔드 설정. 금액·버킷 이름은 공개하지 않으므로 tfvars로만 넘긴다.
# 허용한 이름만 받는다. 여기 값은 plan 출력·상태 파일·태스크 정의에 평문으로 남으므로 비밀값을 넣을 길을 막는다.
# 비밀값은 앱 시크릿(ecs.tf), 이 폴더가 정하는 값은 local.fixed_backend_env에 있다.
variable "app_settings" {
  description = "환경별 백엔드 환경변수(비밀 아님). 키는 환경 이름."
  type        = map(map(string))
  default     = {}

  validation {
    condition     = alltrue([for env in keys(var.app_settings) : contains(["stg", "prd"], env)])
    error_message = "app_settings의 키는 stg·prd다."
  }

  validation {
    condition = alltrue([
      for env, settings in var.app_settings : alltrue([
        for k in keys(settings) : contains([
          "SUPABASE_URL", "NOTE_IMAGE_BUCKET", "GLOSSARY_IMAGE_BUCKET",
          "AI_DAILY_BUDGET_USD", "AI_MONTHLY_BUDGET_USD", "AI_INPUT_USD_PER_MTOK", "AI_OUTPUT_USD_PER_MTOK",
          "CS_AGENT_DISABLED", "CS_AGENT_WIKI_ENABLED", "CS_AGENT_NOTE_HYBRID_ENABLED", "IMAGE_STORAGE",
          "AUTH_PROVIDER", "COGNITO_REGION", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID",
        ], k)
      ])
    ])
    error_message = "app_settings에는 허용한 이름만 쓴다(variables.tf 참고). 비밀값은 앱 시크릿에 넣는다."
  }

  # 앱은 s3도 받지만(backend/app/config.py image_storage), S3 버킷과 태스크 역할의 S3 권한이 아직 없어 여기서 막는다.
  # MEG-349가 둘을 만들면 "s3"를 더한다. 없거나 빈 값은 아래 필수 값 검사가 막는다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : contains(["", "supabase"], trimspace(lookup(settings, "IMAGE_STORAGE", "")))
    ])
    error_message = "IMAGE_STORAGE는 지금 supabase만 쓴다. s3는 MEG-349(버킷·권한) 적용 뒤 허용한다."
  }

  # 인증 설정 네 개(AUTH_PROVIDER, COGNITO_*)는 선택 값이다. 앱이 아직 읽지 않는다(Cognito 구현은 MEG-303 ④).
  # cognito는 그 구현과 Aurora 전환 전까지 여기서 막는다. DB가 Supabase일 때 켜면 새 사용자 ID에 맞는 프로필이 없어
  # 모든 로그인이 401이 된다(MEG-303 설계 7절). 풀 ID와 클라이언트 ID는 infra/app-auth의 output에서 얻는다.
  # 공백을 떼지 않고 비교한다. 이 값은 그대로 컨테이너에 들어가므로, 앞뒤 공백이 붙은 값을 통과시키면
  # 앱이 값을 엄격히 비교할 때 태스크가 시작하지 못한다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : contains(["", "supabase"], lookup(settings, "AUTH_PROVIDER", ""))
    ])
    error_message = "AUTH_PROVIDER는 지금 supabase만 쓴다(비워도 된다. 앞뒤 공백·대문자 없이). cognito는 앱의 Cognito 구현과 Aurora 전환 뒤에 허용한다."
  }

  # 앱은 stg·prd에서 아래 값이 없으면 시작하지 않는다(backend/app/config.py REQUIRED_WHEN_DEPLOYED).
  validation {
    condition = alltrue([
      for env in var.environments : alltrue([
        for k in [
          "SUPABASE_URL", "NOTE_IMAGE_BUCKET", "GLOSSARY_IMAGE_BUCKET", "IMAGE_STORAGE",
          "AI_DAILY_BUDGET_USD", "AI_MONTHLY_BUDGET_USD", "AI_INPUT_USD_PER_MTOK", "AI_OUTPUT_USD_PER_MTOK",
        ] : trimspace(lookup(lookup(var.app_settings, env, {}), k, "")) != ""
      ])
    ])
    error_message = "environments의 각 환경에 app_settings 필수 값 8개가 있어야 한다(terraform.tfvars.example 참고)."
  }

  validation {
    condition     = alltrue(flatten([for env, settings in var.app_settings : [for v in values(settings) : !startswith(trimspace(v), "<")]]))
    error_message = "app_settings에 예시의 <...> 값이 남아 있다."
  }
}
