# 일회성 DB 작업 이미지(MEG-363). psql 17과 마이그레이션을 담는다. 비밀값은 넣지 않는다.
# 빌드(저장소 루트에서): docker build -t <이름> db
# 기반 이미지는 CI의 SQL 시험(.github/workflows/product-ci.yml)과 같은 다이제스트다. DB 서버는 띄우지 않는다.
FROM postgres:17@sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f

# 서울 리전 RDS 인증서 묶음(verify-full용). AWS가 묶음을 바꾸면 체크섬이 달라 빌드가 멈춘다.
# 그때는 AWS 문서에서 변경을 확인하고 값을 바꾼다. 리전을 바꾸면 주소도 바꾼다.
ADD --checksum=sha256:913fb5b814f17af79d4c1622584a8d0ceddf5b0d76fe353d0c7d1186cdd6b229 --chmod=644 \
  https://truststore.pki.rds.amazonaws.com/ap-northeast-2/ap-northeast-2-bundle.pem /opt/db-job/rds-ca.pem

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
