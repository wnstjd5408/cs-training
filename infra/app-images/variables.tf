# 공개 저장소라서 계정마다 다른 값은 terraform.tfvars(커밋 안 함)로만 넘긴다.

variable "owner" {
  description = "공용 실습 계정의 리소스 주인. 이메일 @ 앞부분. infra/app의 owner와 같은 값을 쓴다(태스크 역할을 이 이름으로 가리킨다)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.owner)) && length(var.owner) <= 25
    error_message = "owner는 소문자로 시작하는 소문자·숫자·하이픈 25자 이하로 쓴다(infra/app과 같은 규칙)."
  }
}

variable "home_region" {
  description = "이미지 버킷을 만드는 리전. backend/app/image_storage.py의 S3_REGION과 같아야 한다."
  type        = string
  default     = "ap-northeast-2"
}

# 사람 결정(2026-12-23, MEG-336 S2): stg만 승인했다. prd는 따로 승인받고 infra/app의 prd를 적용한 뒤
# ["stg", "prd"]로 바꿔 적용한다.
variable "environments" {
  description = "이미지 버킷을 만들 앱 환경. 기본은 stg만이다."
  type        = list(string)
  default     = ["stg"]

  validation {
    condition     = length(var.environments) > 0 && length(distinct(var.environments)) == length(var.environments) && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd 중에서 겹치지 않게 고른다."
  }
}

# 계정 ID와 사용자 이름이 들어 있어 기본값을 두지 않는다. infra/db-backup의 backup_admin_arns와 넣는 방법이 같다.
# 버킷 정책의 ArnNotEquals는 *와 ?를 와일드카드로 읽으므로 정확한 ARN만 받는다.
variable "image_admin_arns" {
  description = "이미지 버킷을 관리하는 IAM 사용자·역할 ARN(복사·복구·완전 삭제·보존 설정). 이 밖의 주체는 버킷 정책이 거부한다."
  type        = list(string)

  validation {
    condition = length(var.image_admin_arns) > 0 && alltrue([
      for arn in var.image_admin_arns : can(regex("^arn:aws:iam::[0-9]{12}:(user|role)/[A-Za-z0-9+=,.@_/-]+$", arn))
    ])
    error_message = "image_admin_arns에는 IAM 사용자 또는 역할의 정확한 ARN을 하나 이상 넣는다(assumed-role 세션 ARN·와일드카드는 안 된다)."
  }
}
