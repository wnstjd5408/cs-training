# 앱 태스크 안에서 도는 PostgREST 이미지(MEG-364). 공식 이미지에 RDS 인증서 묶음만 더한다. 비밀값은 넣지 않는다.
# 빌드(저장소 루트에서): docker build --provenance=false --platform linux/amd64 -t <이름> db/postgrest
# 기반 이미지는 앱의 PostgREST 시험(backend/tests/integration/test_postgrest_client.py)과 같은 다이제스트다. 함께 올린다.
FROM postgrest/postgrest:v16.8@sha256:ffef8afee67c1496cf617f21720073295ea5cf8809e8b9b9c1adbb58853f68fe

# 서울 리전 RDS 인증서 묶음(verify-full용). AWS가 묶음을 바꾸면 체크섬이 달라 빌드가 멈춘다.
# 그때는 AWS 문서에서 변경을 확인하고 값을 바꾼다. 리전을 바꾸면 주소도 바꾼다.
# 루트에 둔다. 이 이미지에는 /etc가 없어서 /etc 아래에 넣으면 --chmod가 새로 생기는 /etc까지 644로 만든다.
# 그러면 사용자 1000이 /etc/resolv.conf를 읽지 못해 DB 이름을 찾지 못한다.
ADD --checksum=sha256:913fb5b814f17af79d4c1622584a8d0ceddf5b0d76fe353d0c7d1186cdd6b229 --chmod=644 \
  https://truststore.pki.rds.amazonaws.com/ap-northeast-2/ap-northeast-2-bundle.pem /rds-ca.pem

USER 1000
CMD ["/bin/postgrest"]
