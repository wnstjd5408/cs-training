# apply.ps1·set-password.ps1이 함께 쓰는 대상 확인. 공용 계정이라 다른 사람의 클러스터·시크릿을 넣는 실수를 막는다.
# - 클러스터 ARN이 -Owner로 받은 주인의 <owner>-nrag-aurora이고 -Region과 같은 리전인지
# - 마스터 시크릿이 그 클러스터가 실제로 쓰는 RDS 관리형 시크릿인지(describe-db-clusters로 읽기만 한다)
# - 사용자 시크릿이 같은 계정·리전·주인의 <owner>-<SecretPrefix>-<kind>-<env> 시크릿인지(nrag 또는 원본 DB의 cs-db)
# ARN은 대소문자를 구분해 비교한다(-cnotmatch, -cne).
function Assert-NragTarget {
  param(
    [Parameter(Mandatory)] [string] $Owner,
    [Parameter(Mandatory)] [string] $ClusterArn,
    [Parameter(Mandatory)] [string] $MasterSecretArn,
    [Parameter(Mandatory)] [string] $Region,
    [string] $UserSecretArn,
    [ValidateSet('nrag', 'cs-db')] [string] $SecretPrefix = 'nrag',
    [string] $Kind,
    [string] $Environment
  )

  if ($Owner -cnotmatch '^[a-z][a-z0-9-]*\z') { throw "-Owner는 nrag-aurora/terraform.tfvars의 owner 값이다(소문자·숫자·하이픈)." }
  $o = [regex]::Escape($Owner)

  if ($ClusterArn -cnotmatch "^arn:aws:rds:(?<region>[a-z0-9-]+):(?<account>\d{12}):cluster:$o-nrag-aurora\z") {
    throw "ClusterArn이 $Owner-nrag-aurora 클러스터가 아니다."
  }
  $account = $Matches.account
  if ($Matches.region -cne $Region) { throw "ClusterArn 리전($($Matches.region))이 -Region($Region)과 다르다." }

  if ($MasterSecretArn -cnotmatch "^arn:aws:secretsmanager:${Region}:${account}:secret:") {
    throw "MasterSecretArn이 클러스터와 같은 계정·리전의 시크릿이 아니다."
  }
  $actual = aws rds describe-db-clusters --region $Region --db-cluster-identifier $ClusterArn `
    --query 'DBClusters[0].MasterUserSecret.SecretArn' --output text
  if ($LASTEXITCODE -or $actual -cne $MasterSecretArn) {
    throw "MasterSecretArn이 이 클러스터의 마스터 시크릿이 아니다. terraform output master_secret_arn 값을 쓴다."
  }

  if ($UserSecretArn) {
    if ($UserSecretArn -cnotmatch "^arn:aws:secretsmanager:${Region}:${account}:secret:$o-$SecretPrefix-$Kind-$Environment-[A-Za-z0-9]{6}\z") {
      throw "UserSecretArn이 $Owner 의 $SecretPrefix-$Kind-$Environment 시크릿이 아니다."
    }
  }
  "대상 확인: $Owner-nrag-aurora ($Region)"
}
