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
  description = "생성 모델을 부르는 리전. ECS 백엔드의 BEDROCK_REGION과 태스크 역할 권한에 함께 쓴다. Vercel용 infra/vercel-oidc의 값과는 따로다."
  type        = string
  default     = "ap-northeast-2"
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

# PostgREST 컨테이너의 스위치(MEG-364). 비어 있으면 태스크 정의에 아무것도 더하지 않는다.
# 켜면 그 환경의 앱이 Supabase가 아니라 Aurora(cs_<env>)를 쓴다. 데이터를 옮기기 전에 켜지 않는다(infra/README.md "PostgREST 컨테이너").
variable "postgrest_image_tags" {
  description = "PostgREST를 켤 환경과 이미지 태그(이미지를 만든 커밋의 전체 SHA 40자). 예: { stg = \"<SHA>\" }"
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for env in keys(var.postgrest_image_tags) : contains(var.environments, env)])
    error_message = "postgrest_image_tags의 키는 environments에 있는 환경이어야 한다."
  }

  validation {
    condition     = alltrue([for tag in values(var.postgrest_image_tags) : can(regex("^[0-9a-f]{40}$", tag))])
    error_message = "postgrest_image_tags의 값은 커밋 SHA 40자로 쓴다."
  }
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
          "CS_AGENT_DISABLED", "CS_AGENT_WIKI_ENABLED", "CS_AGENT_NOTE_HYBRID_ENABLED", "CS_AGENT_WEB_SEARCH_ENABLED",
          "IMAGE_STORAGE",
          "AUTH_PROVIDER", "COGNITO_REGION", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID",
          "MAINTENANCE_MODE",
        ], k)
      ])
    ])
    error_message = "app_settings에는 허용한 이름만 쓴다(variables.tf 참고). 비밀값은 앱 시크릿에 넣는다."
  }

  # 전환용 점검 모드 스위치(MEG-356). 선택 값이고, 없으면 컨테이너에 넣지 않는다. 앱은 true·yes 등도 받지만 여기서는 하나로 정한다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : contains(["", "0", "1"], lookup(settings, "MAINTENANCE_MODE", ""))
    ])
    error_message = "MAINTENANCE_MODE는 비우거나 0(꺼짐), 1(켜짐)만 쓴다."
  }

  # 앱이 받는 값과 같다(backend/app/config.py image_storage). 없거나 빈 값은 아래 필수 값 검사가 막는다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : contains(["", "supabase", "s3"], trimspace(lookup(settings, "IMAGE_STORAGE", "")))
    ])
    error_message = "IMAGE_STORAGE는 supabase 또는 s3다(소문자)."
  }

  # s3는 두 환경 모두 받는다(MEG-367). 그 환경의 버킷과 태스크 역할 권한(infra/app-images)을 먼저 적용해야 한다.
  # 버킷이 실제로 있는지는 여기서 보지 않는다. 이름은 아래에서 자기 환경 것인지 본다.
  # 저장소와 버킷 이름을 함께 바꾸게 한다. 한쪽만 바꾸면 앱은 시작하지만 이미지가 모두 깨진다.
  # S3 버킷 이름은 infra/app-images/main.tf의 local.buckets 규칙과 같아야 한다(owner도 같은 값).
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : trimspace(lookup(settings, "IMAGE_STORAGE", "")) != "s3" || (
        lookup(settings, "NOTE_IMAGE_BUCKET", "") == "${var.owner}-cs-learning-note-images-${env}" &&
        lookup(settings, "GLOSSARY_IMAGE_BUCKET", "") == "${var.owner}-cs-learning-glossary-images-${env}"
      )
    ])
    error_message = "IMAGE_STORAGE가 s3면 NOTE_IMAGE_BUCKET은 <owner>-cs-learning-note-images-<env>, GLOSSARY_IMAGE_BUCKET은 <owner>-cs-learning-glossary-images-<env>여야 한다(infra/app-images의 bucket_names 출력)."
  }

  # 다른 환경의 S3 버킷 이름도 막는다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : trimspace(lookup(settings, "IMAGE_STORAGE", "")) != "supabase" || alltrue([
        for k in ["NOTE_IMAGE_BUCKET", "GLOSSARY_IMAGE_BUCKET"] : !contains([
          for pair in setproduct(["note", "glossary"], ["stg", "prd"]) : "${var.owner}-cs-learning-${pair[0]}-images-${pair[1]}"
        ], trimspace(lookup(settings, k, "")))
      ])
    ])
    error_message = "IMAGE_STORAGE가 supabase인데 버킷 이름이 S3 이미지 버킷이다. 되돌릴 때는 버킷 이름 두 개도 Supabase 버킷으로 함께 바꾼다."
  }

  # AUTH_PROVIDER는 필수다(MEG-360). 이름이 아예 없으면 아래 필수 값 검사가 막고, 여기서는 적은 값을 본다.
  # 공백을 떼지 않고 비교한다. 이 값은 그대로 컨테이너에 들어가므로, 앞뒤 공백이 붙은 값을 통과시키면
  # 앱이 값을 엄격히 비교할 때 태스크가 시작하지 못한다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : contains(["supabase", "cognito"], lookup(settings, "AUTH_PROVIDER", "supabase"))
    ])
    error_message = "AUTH_PROVIDER는 supabase 또는 cognito다(빈 값·앞뒤 공백·대문자 없이)."
  }

  # cognito는 그 환경의 DB가 Aurora일 때(PostgREST를 켰을 때)만 받는다(MEG-367). DB가 Supabase일 때 켜면
  # 새 사용자 ID에 맞는 프로필이 없어 모든 로그인이 401이 된다(MEG-303 설계 7절).
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : lookup(settings, "AUTH_PROVIDER", "supabase") != "cognito" || contains(keys(var.postgrest_image_tags), env)
    ])
    error_message = "AUTH_PROVIDER = \"cognito\"는 그 환경의 postgrest_image_tags(Aurora)도 함께 켰을 때만 쓴다."
  }

  # cognito면 COGNITO_* 세 개가 모두 있어야 한다. supabase면 선택 값이고 앱이 읽지 않는다.
  # 풀 ID와 클라이언트 ID는 infra/app-auth의 output에서 얻는다. 자기 환경 것인지는 ecs.tf의 풀 조회가 본다.
  validation {
    condition = alltrue([
      for env, settings in var.app_settings : lookup(settings, "AUTH_PROVIDER", "supabase") != "cognito" || (
        lookup(settings, "COGNITO_REGION", "") == var.home_region &&
        can(regex("^${var.home_region}_[0-9A-Za-z]+$", lookup(settings, "COGNITO_USER_POOL_ID", ""))) &&
        can(regex("^[0-9A-Za-z_+]+$", lookup(settings, "COGNITO_CLIENT_ID", "")))
      )
    ])
    error_message = "AUTH_PROVIDER가 cognito면 COGNITO_REGION(home_region과 같은 값), COGNITO_USER_POOL_ID(<리전>_로 시작), COGNITO_CLIENT_ID를 공백 없이 넣는다."
  }

  # 운영에는 AWS와 Supabase를 섞지 않는다(MEG-302 분할안 v4). prd는 S3, Cognito, PostgREST를 모두 켜거나 모두 끈다.
  # 모두 끈 상태는 리소스를 처음 만들 때 필요해서 받는다. 그 상태로 첫 배포를 하지 않는지는 사람이 확인한다
  # (docs/app-deploy.md "prd를 켤 때"). stg는 하나씩 켜 보는 시험이 있어 제외한다.
  validation {
    condition = !contains(var.environments, "prd") || length(distinct([
      trimspace(lookup(lookup(var.app_settings, "prd", {}), "IMAGE_STORAGE", "")) == "s3",
      lookup(lookup(var.app_settings, "prd", {}), "AUTH_PROVIDER", "") == "cognito",
      contains(keys(var.postgrest_image_tags), "prd"),
    ])) == 1
    error_message = "prd는 IMAGE_STORAGE = \"s3\", AUTH_PROVIDER = \"cognito\", postgrest_image_tags의 prd를 모두 켜거나 모두 끈다. 운영에 AWS와 Supabase를 섞지 않는다."
  }

  # stg와 prd가 같은 Supabase 프로젝트를 쓰지 못하게 한다(MEG-367). 호스트만 소문자로 비교한다.
  # 두 주소를 서로 바꿔 넣은 것은 알 수 없다. 자기 환경의 프로젝트인지는 사람이 확인한다.
  validation {
    condition = length(distinct([
      for env, settings in var.app_settings : try(regex("^(?:[a-z]+://)?([^/:?#]+)", lower(trimspace(settings["SUPABASE_URL"])))[0], env)
    ])) == length(var.app_settings)
    error_message = "stg와 prd의 SUPABASE_URL이 같다. 환경마다 자기 Supabase 프로젝트를 쓴다."
  }

  # 앱은 stg·prd에서 아래 값이 없으면 시작하지 않는다(backend/app/config.py REQUIRED_WHEN_DEPLOYED).
  validation {
    condition = alltrue([
      for env in var.environments : alltrue([
        for k in [
          "SUPABASE_URL", "NOTE_IMAGE_BUCKET", "GLOSSARY_IMAGE_BUCKET", "IMAGE_STORAGE", "AUTH_PROVIDER",
          "AI_DAILY_BUDGET_USD", "AI_MONTHLY_BUDGET_USD", "AI_INPUT_USD_PER_MTOK", "AI_OUTPUT_USD_PER_MTOK",
        ] : trimspace(lookup(lookup(var.app_settings, env, {}), k, "")) != ""
      ])
    ])
    error_message = "environments의 각 환경에 app_settings 필수 값 9개가 있어야 한다(terraform.tfvars.example 참고)."
  }

  validation {
    condition     = alltrue(flatten([for env, settings in var.app_settings : [for v in values(settings) : !startswith(trimspace(v), "<")]]))
    error_message = "app_settings에 예시의 <...> 값이 남아 있다."
  }
}
