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
  description = "앱과 같은 리전. 이미지의 RDS 인증서 묶음도 이 리전 것이다(db/postgrest/Dockerfile)."
  type        = string
  default     = "ap-northeast-2"
}

variable "environments" {
  description = "저장소와 권한을 만들 환경. infra/app에 있는 환경만 쓴다. 기본은 stg만이다."
  type        = list(string)
  default     = ["stg"]

  validation {
    condition     = length(var.environments) > 0 && length(distinct(var.environments)) == length(var.environments) && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd 중에서 겹치지 않게 고른다."
  }
}
