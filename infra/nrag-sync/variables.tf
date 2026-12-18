# 공개 저장소라서 계정마다 다른 값은 terraform.tfvars(커밋 안 함)로만 넘긴다.
# 설계 근거: MEG-306 Aurora 아키텍처 설계 v0.3 4.2절(동기화 흐름)·5절(권한), 결정 A1·A2·A8.

variable "owner" {
  description = "공용 실습 계정의 리소스 주인. 이메일 @ 앞부분. infra/nrag-aurora의 owner와 같은 값을 쓴다."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.owner))
    error_message = "owner는 소문자로 시작하고 소문자·숫자·하이픈만 쓴다(infra/nrag-aurora와 같은 규칙)."
  }
}

# A1: Aurora와 Titan 임베딩은 서울에 둔다. IAM은 글로벌이고, 이 리전은 클러스터·시크릿 조회와 Titan 조건에 쓴다.
variable "nrag_region" {
  description = "Aurora 클러스터·시크릿이 있고 Titan을 부르는 리전"
  type        = string
  default     = "ap-northeast-2"
}

variable "nrag_embedding_model_id" {
  description = "문단 임베딩 모델 ID. infra/vercel-oidc의 같은 변수와 같아야 한다(질문·문단 같은 모델, A1)."
  type        = string
  default     = "amazon.titan-embed-text-v2:0"
}

# A2: 환경마다 역할 하나. infra/nrag-aurora의 environments와 같은 값이다.
variable "environments" {
  description = "동기화 역할을 만들 환경. 역할 이름 <owner>-nrag-sync-<env>, GitHub Environment nrag-sync-<env>"
  type        = list(string)
  default     = ["stg", "prd"]

  validation {
    condition     = length(var.environments) > 0 && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd만 쓴다(infra/nrag-aurora와 같다)."
  }
}

# infra/github-oidc의 같은 변수와 같은 값이다. 이 저장소는 OIDC 토큰 sub가 불변 형식(owner@ID/name@ID)이다.
# 두 ID는 공개 저장소의 공개 식별자라 커밋해도 된다.
variable "github_subject_repository" {
  description = "동기화 워크플로를 실행할 GitHub 저장소의 sub 클레임 표기(owner@ID/name@ID)"
  type        = string
  default     = "wnstjd5408@73061276/cs-training@1421732974"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+@[0-9]+/[A-Za-z0-9_.-]+@[0-9]+$", var.github_subject_repository))
    error_message = "owner@ID/name@ID 형식만 허용한다(와일드카드 금지)."
  }
}
