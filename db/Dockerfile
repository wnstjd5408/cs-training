# 일회성 DB 작업 이미지(MEG-363). psql 17과 마이그레이션을 담는다. 비밀값은 넣지 않는다.
# 빌드(저장소 루트에서): docker build -t <이름> db

# 덤프를 비공개 버킷에서 받는 AWS CLI v2(MEG-370). 버전과 체크섬을 고정한다.
# AWS는 이 파일의 SHA-256을 공개하지 않고 PGP 서명만 준다. 아래 값은 2.44.8의 서명을 AWS 문서의 공개 키
# (지문 FB5D B77F D5C1 18B8 0511 ADA8 A631 0ACC 4672 475C)로 확인한 파일에서 계산했다. 버전을 올릴 때도 똑같이 한다.
# https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html
FROM busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028 AS aws-cli
ADD --checksum=sha256:26bcf80dd4a42ea441b4d0e6a993bc517814e4aa2af56d9b943996148cbeae32 \
  https://awscli.amazonaws.com/awscli-exe-linux-x86_64-2.44.8.zip /tmp/aws-cli.zip
RUN unzip -q /tmp/aws-cli.zip -d /tmp && chmod -R a+rX,go-w /tmp/aws/dist

# 기반 이미지는 CI의 SQL 시험(.github/workflows/product-ci.yml)과 같은 다이제스트다. DB 서버는 띄우지 않는다.
FROM postgres:17@sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f

# 서울 리전 RDS 인증서 묶음(verify-full용). AWS가 묶음을 바꾸면 체크섬이 달라 빌드가 멈춘다.
# 그때는 AWS 문서에서 변경을 확인하고 값을 바꾼다. 리전을 바꾸면 주소도 바꾼다.
ADD --checksum=sha256:913fb5b814f17af79d4c1622584a8d0ceddf5b0d76fe353d0c7d1186cdd6b229 --chmod=644 \
  https://truststore.pki.rds.amazonaws.com/ap-northeast-2/ap-northeast-2-bundle.pem /opt/db-job/rds-ca.pem

COPY --from=aws-cli /tmp/aws/dist /opt/aws-cli

COPY --chmod=755 job/db-job.sh /opt/db-job/db-job.sh
# 데이터 이전(MEG-365)에 쓰는 SQL과 덤프 변환 스크립트
COPY --chmod=644 job/import-files.pl job/load.sql job/load-check.sql job/move.sql job/empty-target.sql job/checksums.sql /opt/db-job/
# cluster/의 SQL은 넣지 않는다. 마스터 권한이 필요해 infra/nrag-db/apply.ps1로 적용한다(db/README.md).
COPY --chmod=644 migrations/*.sql /opt/db-job/migrations/

# 디렉터리는 COPY --chmod 때문에 읽지 못하게 될 수 있어 권한을 따로 맞춘다.
RUN chmod 755 /opt/db-job /opt/db-job/migrations && install -d -o postgres -g postgres -m 700 /work

USER postgres
WORKDIR /work
ENTRYPOINT ["/opt/db-job/db-job.sh"]
CMD ["status"]
