# 공개 저장소라서 계정마다 다른 값은 terraform.tfvars(커밋 안 함)로만 넘긴다.

variable "owner" {
  description = "공용 실습 계정의 리소스 주인. 이메일 @ 앞부분. infra/app의 owner와 같은 값을 쓴다."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.owner)) && length(var.owner) <= 25
    error_message = "owner는 소문자로 시작하는 소문자·숫자·하이픈 25자 이하로 쓴다(infra/app과 같은 규칙)."
  }
}

variable "home_region" {
  description = "작업을 실행하는 리전. Aurora와 같아야 한다. 이미지의 RDS 인증서 묶음도 이 리전 것이다(db/Dockerfile)."
  type        = string
  default     = "ap-northeast-2"
}

# prd는 이 이슈(MEG-363)의 범위가 아니다. 따로 승인받은 뒤 ["stg", "prd"]로 바꾼다.
variable "environments" {
  description = "DB 작업을 만들 환경. 기본은 stg만이다."
  type        = list(string)
  default     = ["stg"]

  validation {
    condition     = length(var.environments) > 0 && length(distinct(var.environments)) == length(var.environments) && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd 중에서 겹치지 않게 고른다."
  }
}

variable "image_tag" {
  description = "실행할 이미지의 태그. 이미지를 만든 커밋의 전체 SHA(40자)."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.image_tag))
    error_message = "image_tag는 커밋 SHA 40자로 쓴다."
  }
}

variable "log_retention_days" {
  description = "작업 로그 보관 일수"
  type        = number
  default     = 30
}

# 덤프 버킷과 읽기 권한을 만들 환경(MEG-370). 데이터를 옮기는 동안에만 넣고, 끝나면 다시 비워 apply한다.
variable "dump_environments" {
  description = "덤프 전달용 버킷과 DB 작업의 읽기 권한을 만들 환경. 기본은 없음이다. environments에 있는 환경만 넣는다."
  type        = list(string)
  default     = []

  validation {
    condition     = length(distinct(var.dump_environments)) == length(var.dump_environments) && alltrue([for e in var.dump_environments : contains(var.environments, e)])
    error_message = "dump_environments에는 environments에 있는 환경만 겹치지 않게 넣는다."
  }
}

# 계정 ID와 사용자 이름이 들어 있어 저장소에 값을 두지 않는다. infra/db-backup의 backup_admin_arns와 넣는 방법이 같다.
# 버킷 정책의 ArnNotEquals는 *와 ?를 와일드카드로 읽으므로 정확한 ARN만 받는다.
variable "dump_admin_arns" {
  description = "덤프를 올리고 지우는 IAM 사용자·역할 ARN. plan과 apply를 하는 본인이 반드시 들어 있어야 한다. 이 밖의 주체는 버킷 정책이 거부한다."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.dump_environments) == 0 || length(var.dump_admin_arns) > 0
    error_message = "dump_environments를 넣으면 dump_admin_arns도 하나 이상 넣는다."
  }

  validation {
    condition     = alltrue([for arn in var.dump_admin_arns : can(regex("^arn:aws:iam::[0-9]{12}:(user|role)/[A-Za-z0-9+=,.@_/-]+$", arn))])
    error_message = "dump_admin_arns에는 IAM 사용자 또는 역할의 정확한 ARN을 넣는다(assumed-role 세션 ARN·와일드카드는 안 된다)."
  }
}
