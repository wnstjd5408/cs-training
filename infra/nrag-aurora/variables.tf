# 공개 저장소라서 계정마다 다른 값은 terraform.tfvars(커밋 안 함)로만 넘긴다.
# 설계 근거: MEG-306 Aurora 아키텍처 설계 v0.3 결정 A1~A10.

variable "owner" {
  description = "공용 실습 계정의 리소스 주인. 이메일 @ 앞부분. infra/의 owner와 같은 값을 쓴다."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.owner))
    error_message = "owner는 소문자로 시작하고 소문자·숫자·하이픈만 쓴다(RDS 식별자는 글자로 시작해야 한다)."
  }
}

# PRD D3: 새로 만드는 저장 자원은 서울에 둔다.
variable "home_region" {
  description = "클러스터·시크릿·경보를 만드는 리전"
  type        = string
  default     = "ap-northeast-2"
}

# A4: 서울 기본 버전 17.9에 고정한다(pgvector 0.8.1, Data API 지원). 올릴 때는 사람이 일정을 잡고
# 올린 뒤 ALTER EXTENSION vector UPDATE를 따로 실행한다(확장은 엔진과 함께 올라가지 않는다).
variable "engine_version" {
  description = "Aurora PostgreSQL 엔진 버전(A4)"
  type        = string
  default     = "17.9"

  validation {
    condition     = can(regex("^17\\.[0-9]+$", var.engine_version))
    error_message = "엔진은 Aurora PostgreSQL 17 마이너 버전으로 둔다(파라미터 그룹 family가 aurora-postgresql17이다)."
  }
}

# 자동 일시정지를 쓰지 않으므로 최소는 0.5 ACU다. 재개 15~30초가 검색 예산 3초와 맞지 않는다(PRD D10).
variable "min_acu" {
  description = "Serverless v2 최소 용량(ACU). 상시 켜 둔다."
  type        = number
  default     = 0.5

  validation {
    condition     = var.min_acu >= 0.5
    error_message = "자동 일시정지를 쓰지 않으므로 min_acu는 0.5 이상이다(PRD D10)."
  }
}

# A3: 최대 2 ACU. 2 ACU로 한 달 내내 돌면 약 USD 292다.
variable "max_acu" {
  description = "Serverless v2 최대 용량(ACU, A3)"
  type        = number
  default     = 2

  validation {
    condition     = var.max_acu >= var.min_acu && var.max_acu <= 2
    error_message = "max_acu는 min_acu 이상, 2 이하로 둔다(A3). 올리려면 설계를 먼저 바꾼다."
  }
}

# 이 값을 넘는 용량이 acu_alarm_periods 동안 이어지면 경보를 보낸다. 평소 0.5 ACU에 머물러야 정상이다.
variable "acu_alarm_threshold" {
  description = "ACU 경보 기준(ServerlessDatabaseCapacity 최댓값이 이 값을 넘으면 경보)"
  type        = number
  default     = 1

  validation {
    condition     = var.acu_alarm_threshold >= var.min_acu && var.acu_alarm_threshold < var.max_acu
    error_message = "acu_alarm_threshold는 min_acu 이상, max_acu 미만이다. max_acu 이상이면 경보가 울릴 수 없다."
  }
}

variable "acu_alarm_periods" {
  description = "ACU 경보까지 기다리는 5분 구간 수(기본 6 = 30분)"
  type        = number
  default     = 6
}

variable "alert_email" {
  description = "ACU 경보를 받을 이메일. 커밋하지 않는다."
  type        = string
  sensitive   = true
}

# A9: 백업 보존 1일. 벡터는 Supabase에서 다시 만들 수 있는 사본이다.
variable "backup_retention_days" {
  description = "자동 백업 보존 일수(A9)"
  type        = number
  default     = 1
}

# 새 VPC 대역. 다른 VPC와 피어링하지 않으므로 겹쳐도 동작에는 문제가 없다. 콘솔에서 구분하기 쉽게 따로 둔다.
variable "vpc_cidr" {
  description = "Aurora 전용 VPC 대역"
  type        = string
  default     = "10.86.0.0/16"
}

# A2: 클러스터 하나에 DB 둘. 환경 이름은 DB 이름·DB 사용자·시크릿 이름에 들어간다.
variable "environments" {
  description = "DB와 시크릿을 나누는 환경 이름(A2)"
  type        = list(string)
  default     = ["stg", "prd"]

  validation {
    condition     = length(var.environments) > 0 && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd만 쓴다. infra/nrag-db/의 스크립트와 90_verify.sql이 이 두 이름만 다룬다. 늘리려면 그쪽도 함께 고친다."
  }
}
