# 버킷 이름에는 owner가 들어 있다. 이슈·PR·공개 로그에 옮기지 않는다.

output "bucket_names" {
  description = "환경별 이미지 버킷. note는 NOTE_IMAGE_BUCKET, glossary는 GLOSSARY_IMAGE_BUCKET 값이다."
  value = {
    for e in var.environments : e => {
      for kind in keys(local.kinds) : kind => aws_s3_bucket.image["${e}-${kind}"].bucket
    }
  }
}
