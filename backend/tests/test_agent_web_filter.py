"""CS Agent 웹 검색의 순수 규칙 (MEG-389 AC-4·AC-5, 웹 근거 답변 API spec v0.3 2.3·4절). 네트워크와 DB가 없다."""

import pytest

from app.agent_web_filter import (
    ALLOWED_HOSTS,
    MAX_WEB_EXCERPT_CHARS,
    MAX_WEB_TITLE_CHARS,
    clean_path,
    filter_results,
    language_of,
    search_query,
    site_of,
    text_language,
    url_language,
)

ENGLISH = (
    "An Application Load Balancer functions at the application layer. After the load balancer receives a request, "
    "it evaluates the listener rules in priority order to determine which rule to apply."
)


def result(url="https://docs.python.org/3/library/asyncio.html", title="Title", text=ENGLISH):
    return {"url": url, "title": title, "text": text}


def urls(raw):
    return [item.url for item in filter_results(raw)]


# --- 보내는 글 (AC-4) ---


@pytest.mark.parametrize(
    "question, sent",
    [
        ("ALB와 NLB는 언제 골라야 하나요?", "ALB와 NLB는 언제 골라야 하나요?"),
        ("  앞뒤 공백  ", "앞뒤 공백"),
        ("hong.gil+dong@example.co.kr로 답해 줘. TCP란?", "로 답해 줘. TCP란?"),
        ("내 번호는 010-1234-5678입니다. DNS란?", "내 번호는 입니다. DNS란?"),
        ("01012345678 DNS", "DNS"),
        ("010 1234 5678 DNS", "DNS"),
        ("010.1234.5678 DNS", "DNS"),
        ("010 - 1234 - 5678 DNS", "DNS"),
        ("011-123-4567 DNS", "DNS"),
        ("02-123-4567 DNS", "DNS"),
        ("(02) 1234-5678 DNS", "DNS"),
        ("031-123-4567 DNS", "DNS"),
        ("070-1234-5678 DNS", "DNS"),
        ("+82 10-1234-5678 DNS", "DNS"),
        ("+821012345678 DNS", "DNS"),
        ("+1 (555) 123-4567 DNS", "DNS"),
        ("(555) 123-4567 DNS", "DNS"),
        ("1588-1234 DNS", "DNS"),
    ],
)
def test_only_email_and_phone_patterns_are_removed(question, sent):
    assert search_query(question) == sent


@pytest.mark.parametrize(
    "question",
    [
        "192.168.0.1과 10.0.0.1의 차이", "포트 8080-9090 범위", "MTU 1500-1600 바이트", "RFC 9110과 RFC 9112",
        "2026-12-30 릴리스", "0.0.0.0/0과 127.0.0.1", "11110000 00001111 비트 연산", "3.141592653589793", "C++ a@b 연산자",
        "2^31-1은 2147483647", "255.255.255.0 서브넷", "UUID 550e8400-e29b-41d4-a716-446655440000",
    ],
)
def test_technical_numbers_stay(question):
    assert search_query(question) == question


@pytest.mark.parametrize("question", ["a@example.com", " <a@example.com> ", "010-1234-5678?", "a@example.com, 010-1234-5678"])
def test_a_question_of_only_personal_patterns_becomes_empty(question):
    assert search_query(question) == ""


# --- 주소 (AC-5) ---


def test_the_host_table_is_the_one_in_the_spec():
    assert len(ALLOWED_HOSTS) == 25
    for host in ALLOWED_HOSTS:
        assert site_of(f"https://{host}/a") == host


@pytest.mark.parametrize(
    "url", ["https://docs.python.org:443/3/", "HTTPS://DOCS.Python.ORG/3/", "https://docs.python.org", "https://docs.python.org/한글"]
)
def test_equivalent_spellings_of_an_allowed_host_pass(url):
    assert site_of(url) == "docs.python.org"


@pytest.mark.parametrize(
    "url",
    [
        "http://docs.python.org/3/", "ftp://docs.python.org/", "javascript:alert(1)", "//docs.python.org/3/",
        "https:docs.python.org/3/", "https:///docs.python.org/3/", "https://docs.python.org:8443/3/", "https://docs.python.org:80/",
        "https://docs.python.org:x/", "https://user@docs.python.org/", "https://user:pw@docs.python.org/", "https://@docs.python.org/",
        "https://docs.python.org@evil.example/", "https://docs.python.org\\@evil.example/", "https://evil.example\\.docs.python.org/",
        "https://docs.python.org.evil.example/", "https://evil-docs.python.org/", "https://docs.python.org./3/", "https://python.org/",
        "https://community.cloudflare.com/t/1", "https://discuss.kubernetes.io/t/1", "https://v1-34.docs.kubernetes.io/docs/",
        "https://rfc-editor.org/rfc/rfc1", "https://docs.doc\u212Aer.com/", "https://[::1/", " https://docs.python.org/",
        "https://docs.python.org/a b", "https://docs.python\n.org/", "https://docs.python.org/\x00", "",
    ],
)
def test_other_addresses_are_rejected(url):
    assert site_of(url) is None
    assert urls([result(url=url)]) == []


@pytest.mark.parametrize(
    "path, clean",
    [
        ("/a/./b/../c", "/a/c"), ("/%61nswers/", "/answers"), ("/a/%2e%2e/b", "/b"), ("/a/%252e%252e/b", "/b"),
        ("//a///b", "/a/b"), ("/../../a", "/a"), ("", "/"), ("/a%2Fb", "/a/b"), ("/a%5Cb", "/a/b"),
    ],
)
def test_paths_are_decoded_and_dot_segments_resolved(path, clean):
    assert clean_path(path) == clean


@pytest.mark.parametrize(
    "url",
    [
        "https://www.postgresql.org/message-id/abc", "https://www.postgresql.org/message-id/flat/abc", "https://www.postgresql.org/list/",
        "https://www.postgresql.org/list", "https://www.postgresql.org/Message-ID/abc", "https://www.postgresql.org/docs/../list/x",
        "https://www.postgresql.org/%6cist/x", "https://www.postgresql.org/%256cist/x", "https://www.postgresql.org/docs/%2e%2e/list/x",
        "https://www.postgresql.org//list/x", "https://learn.microsoft.com/answers/questions/1", "https://learn.microsoft.com/en-us/answers/questions/1",
        "https://learn.microsoft.com/ko-kr/Answers/a", "https://learn.microsoft.com/zh-hans-cn/answers/a",
        "https://learn.microsoft.com/en-us/%61nswers/a", "https://learn.microsoft.com/en-us/docs/../answers/a",
    ],
)
def test_forum_paths_are_excluded(url):
    assert urls([result(url=url)]) == []


@pytest.mark.parametrize(
    "url",
    [
        "https://www.postgresql.org/docs/current/sql-listen.html", "https://www.postgresql.org/docs/list/", "https://www.postgresql.org/listing/",
        "https://learn.microsoft.com/en-us/azure/answers/", "https://learn.microsoft.com/en-us/answers-overview",
        "https://nginx.org/en/list/", "https://redis.io/answers/1",
    ],
)
def test_similar_paths_are_kept(url):
    assert urls([result(url=url)]) == [url]


# --- 빠진 값, 중복, 순서, 길이 ---


@pytest.mark.parametrize("field", ["title", "url", "text"])
@pytest.mark.parametrize("value", [None, "", "  \n", 3, "\x00"])
def test_a_result_without_a_title_url_or_text_is_dropped(field, value):
    assert filter_results([{**result(), field: value}]) == []
    missing = result()
    del missing[field]
    assert filter_results([missing]) == []


def test_items_that_are_not_objects_are_dropped():
    assert filter_results([None, "x", 1, [], result()]) == filter_results([result()])


def test_the_same_address_without_its_fragment_is_kept_once_in_rank_order():
    base = "https://nginx.org/en/docs/http.html"
    raw = [result(url=f"{base}#a"), result(url="https://redis.io/docs/"), result(url=base), result(url=f"{base}#b"),
           result(url="https://NGINX.org:443/en/docs/http.html"), result(url=f"{base}?v=2")]
    assert urls(raw) == [f"{base}#a", "https://redis.io/docs/", f"{base}?v=2"]


def test_titles_and_extracts_are_cut_and_cleaned_for_storage():
    [item] = filter_results([result(title=" 가\n나\x00\ud800 " + "t" * 400, text="\x07" + ENGLISH + "\x00" + " word" * 1000)])
    assert item.title.startswith("가 나 t") and len(item.title) == MAX_WEB_TITLE_CHARS
    assert item.text.startswith("An Application") and len(item.text) == MAX_WEB_EXCERPT_CHARS
    (item.title + item.text).encode()
    assert "\x00" not in item.title + item.text and item.site == "docs.python.org"


# --- 언어 (AC-5) ---

FOREIGN = {
    "fr": [
        "Un équilibreur de charge répartit le trafic entrant sur plusieurs cibles. Il est possible de définir des règles pour chaque "
        "écouteur, et le service vérifie que les cibles sont saines avant de transmettre la requête.",
        "Le protocole TCP est un protocole de transport fiable. La connexion est etablie en trois temps.",
        "Utilisez la commande git commit pour enregistrer les modifications. The index is updated. Les fichiers sont dans le depot.",
    ],
    "de": [
        "Ein Load Balancer verteilt den eingehenden Datenverkehr auf mehrere Ziele. Die Regeln werden in der angegebenen Reihenfolge "
        "ausgewertet, und der Dienst prüft, ob die Ziele fehlerfrei sind.",
        "In diesem Artikel wird beschrieben, wie man in Windows Server die Failover Cluster Manager Konsole und das Cluster Update Tool startet.",
    ],
    "es": [
        "Un balanceador de carga distribuye el tráfico entrante entre varios destinos. Las reglas se evalúan por orden de prioridad "
        "y el servicio comprueba que los destinos estén en buen estado.",
        "El protocolo de control de transmision es fiable y permite la entrega de datos en orden para las aplicaciones.",
    ],
    "pt": [
        "Um balanceador de carga distribui o tráfego de entrada entre vários destinos. As regras são avaliadas em ordem de prioridade "
        "e o serviço verifica se os destinos estão íntegros.",
        "O protocolo de transporte permite a entrega de dados em ordem para as aplicacoes e garante o controle de fluxo.",
    ],
    "it": [
        "Un sistema di bilanciamento del carico distribuisce il traffico in entrata tra più destinazioni. Le regole vengono valutate "
        "in ordine di priorità e il servizio verifica che le destinazioni siano integre.",
        "Il protocollo di trasporto consente la consegna dei dati in ordine per le applicazioni e il controllo del flusso.",
    ],
    "nl": ["Dit is een van de protocollen die is ontworpen om gegevens of berichten te versturen. Het is niet duidelijk of het is toegestaan."],
    "sv": ["En lastbalanserare fördelar trafiken mellan flera mål och kontrollerar att de är friska innan den skickar vidare en begäran."],
    "da": ["En server er en maskine der er klar til at svare for en klient, og det er en god ide at have mere end en."],
    "id": ["Penyeimbang beban mendistribusikan lalu lintas masuk ke beberapa target dan memeriksa apakah target tersebut sehat."],
    "ja": ["ロードバランサーは受信トラフィックを複数のターゲットに分散します。HTTP と HTTPS を使用できます。",
           "TCP HTTP HTTPS DNS TLS UDP IP the of is and to を使用します"],
    "zh": ["负载均衡器将传入流量分配到多个目标。 Application Load Balancer the of is to and"],
    "ru": ["Балансировщик нагрузки распределяет входящий трафик между несколькими целями."],
}


@pytest.mark.parametrize("text", [text for texts in FOREIGN.values() for text in texts])
def test_no_other_language_is_judged_english_or_korean(text):
    assert text_language(text) is None


@pytest.mark.parametrize(
    "text",
    [
        ENGLISH,
        "The Transmission Control Protocol is a connection-oriented protocol. It provides reliable delivery of a stream of bytes.",
        "A Pod is the smallest deployable unit that you can create and manage in Kubernetes. Pods are designed to be ephemeral.",
        "Use SELECT to retrieve rows. If the WHERE clause is specified, all rows that do not satisfy the condition are eliminated from the output.",
        "This document obsoletes RFC 7230 and defines the HTTP/1.1 message syntax. The key words MUST and SHOULD are to be interpreted as "
        "described in BCP 14 when they appear in all capitals.",
    ],
)
def test_english_documentation_is_english(text):
    assert text_language(text) == "en"


@pytest.mark.parametrize(
    "text",
    ["로드 밸런서는 들어오는 트래픽을 여러 대상에 분산합니다.", "Pod는 Kubernetes에서 생성하고 관리할 수 있는 가장 작은 배포 단위입니다.",
     "Application Load Balancer는 OSI 7계층에서 작동합니다. listener rule을 우선순위대로 평가합니다."],
)
def test_korean_documentation_is_korean(text):
    assert text_language(text) == "ko"


@pytest.mark.parametrize("text", ["", "123 456", "GET /index.html HTTP/1.1", "kubectl get pods -n kube-system -o wide", "the of is"])
def test_short_or_code_only_extracts_are_undecided(text):
    assert text_language(text) is None


@pytest.mark.parametrize(
    "url, language",
    [
        ("https://learn.microsoft.com/ko-kr/azure/", "ko"), ("https://learn.microsoft.com/en-us/azure/", "en"),
        ("https://developer.mozilla.org/en-US/docs/Web", "en"), ("https://developer.mozilla.org/fr/docs/Web", "fr"),
        ("https://docs.aws.amazon.com/ja_jp/vpc/", "ja"), ("https://docs.aws.amazon.com/ko_kr/vpc/", "ko"),
        ("https://aws.amazon.com/es/s3/", "es"), ("https://aws.amazon.com/jp/s3/", "ja"), ("https://aws.amazon.com/tr/s3/", "tr"),
        ("https://kubernetes.io/zh-cn/docs/", "zh"), ("https://learn.microsoft.com/zh-hans-cn/x", "zh"), ("https://kubernetes.io/pt-br/docs/", "pt"),
        ("https://dev.mysql.com/doc/refman/8.0/ja/x.html", "ja"), ("https://dev.mysql.com/doc/refman/8.0/en/x.html", "en"),
        ("https://nginx.org/ru/docs/", "ru"), ("https://web.dev/articles/x?hl=de", "de"), ("https://web.dev/articles/x?hl=pt-br", "pt"),
        ("https://nginx.org/%66r/docs/", "fr"), ("https://nginx.org/en/docs/?lang=fr", "fr"),
        # 언어 표시가 아닌 것
        ("https://www.w3.org/TR/webauthn/", None), ("https://www.w3.org/tr/webauthn/", None),
        ("https://docs.aws.amazon.com/cli/latest/reference/es/", None), ("https://docs.python.org/3/library/", None),
        ("https://docs.aws.amazon.com/vpc/latest/us-east-1/", None), ("https://docs.docker.com/reference/no-op/", None),
        ("https://www.rfc-editor.org/rfc/rfc9110", None),
    ],
)
def test_the_language_mark_in_the_address(url, language):
    assert url_language(url) == language


def test_the_address_mark_wins_over_the_extract():
    assert language_of("https://docs.aws.amazon.com/fr_fr/vpc/", ENGLISH) == "fr"
    assert language_of("https://docs.aws.amazon.com/vpc/", ENGLISH) == "en"


def test_other_and_undecided_languages_are_dropped_when_korean_or_english_exists():
    french = result(url="https://kubernetes.io/docs/a", text=FOREIGN["fr"][0])
    code = result(url="https://kubernetes.io/docs/b", text="kubectl get pods")
    english = result(url="https://kubernetes.io/docs/c")
    korean = result(url="https://kubernetes.io/ko/docs/d", text="kubectl")
    assert urls([french, code, english, korean]) == [english["url"], korean["url"]]
    assert urls([french, code]) == [french["url"], code["url"]]
