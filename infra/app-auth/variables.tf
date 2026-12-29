# 공개 저장소라서 계정마다 다른 값은 terraform.tfvars(커밋 안 함)로만 넘긴다.

variable "owner" {
  description = "공용 실습 계정의 리소스 주인. 이메일 @ 앞부분. infra/app의 owner와 같은 값을 쓴다(태스크 역할을 이 이름으로 가리킨다)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.owner)) && length(var.owner) <= 25
    error_message = "owner는 소문자로 시작하는 소문자·숫자·하이픈 25자 이하로 쓴다(infra/app과 같은 규칙)."
  }
}

# 사용자 풀 API와 Essentials 요금제가 서울에 있다(설계 4.8절). 앱의 COGNITO_REGION도 이 값이다.
variable "home_region" {
  description = "사용자 풀을 만드는 리전. infra/app의 home_region과 같아야 한다."
  type        = string
  default     = "ap-northeast-2"
}

# stg만 먼저 만든다(MEG-354). prd 풀은 stg 전체 이전 연습이 통과한 뒤 전환 이슈에서 따로 승인받고
# infra/app의 prd를 적용한 다음 ["stg", "prd"]로 바꿔 적용한다.
variable "environments" {
  description = "사용자 풀을 만들 앱 환경. 기본은 stg만이다."
  type        = list(string)
  default     = ["stg"]

  validation {
    condition     = length(var.environments) > 0 && length(distinct(var.environments)) == length(var.environments) && alltrue([for e in var.environments : contains(["stg", "prd"], e)])
    error_message = "환경은 stg·prd 중에서 겹치지 않게 고른다."
  }
}
