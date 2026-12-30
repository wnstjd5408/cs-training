"""CS Agent 웹 검색의 순수 규칙: 보내는 글과 결과 거르기 (MEG-389, 웹 근거 답변 API spec v0.3 2.3·4절).

외부 호출과 DB가 없다. 제목·주소·발췌는 외부에서 온 믿을 수 없는 글이므로 여기서 모양을 확인한 것만 밖으로 나간다.

- search_query: 질문 글에서 이메일과 전화번호 형식만 지운다. 다른 글을 더하지 않는다.
- filter_results: 빠진 값 → 주소(https·호스트·포트·사용자 정보) → 제외 경로 → 중복 → 언어 순서로 거른다.
  상위 MAX_WEB_RESULTS개로 자르는 것은 부르는 쪽이 한다(거른 뒤 남은 수를 기록해야 하기 때문이다).
- 언어: 주소의 언어 표시를 먼저 보고, 없으면 발췌로 정한다. 확인되지 않으면 판정 불명이다. 로마자가 많다는 이유만으로
  영어로 보지 않는다.
"""

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qsl, unquote, urlsplit

MAX_QUERY_CHARS = 200
# 모델에 주는 웹 발췌 수와 길이(spec 결정 Q2, 3.2절)
MAX_WEB_RESULTS = 3
MAX_WEB_EXCERPT_CHARS = 1500
MAX_WEB_TITLE_CHARS = 300

# 정확히 같은 호스트만 받는다(spec 결정 Q1). 값을 바꾸려면 PR 검토를 거친다.
ALLOWED_HOSTS = frozenset(
    {
        "www.rfc-editor.org",
        "developer.mozilla.org",
        "kubernetes.io",
        "www.postgresql.org",
        "oauth.net",
        "docs.aws.amazon.com",
        "aws.amazon.com",
        "docs.oracle.com",
        "learn.microsoft.com",
        "dev.mysql.com",
        "www.w3.org",
        "html.spec.whatwg.org",
        "fetch.spec.whatwg.org",
        "url.spec.whatwg.org",
        "websockets.spec.whatwg.org",
        "developers.cloudflare.com",
        "www.cloudflare.com",
        "blog.cloudflare.com",
        "web.dev",
        "man7.org",
        "www.man7.org",
        "docs.python.org",
        "redis.io",
        "docs.docker.com",
        "nginx.org",
    }
)
# 허용 호스트 안의 Q&A·메일링 리스트(결정 D27). 정리한 경로(소문자, 끝에 / 붙임)의 앞부분과 비교한다.
_EXCLUDED_PATHS = {
    "www.postgresql.org": re.compile(r"/(?:message-id|list)/"),
    "learn.microsoft.com": re.compile(r"/(?:[a-z]{2,3}(?:[-_][a-z0-9]{2,8}){0,2}/)?answers/"),
}


# --- 보내는 글 (spec 2.3절) ---

_EMAIL = re.compile(r"[A-Za-z0-9._%+\-]+[@＠][A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+")
_SEP = r"[\s.\-‐-―]{0,3}"
_PHONE = re.compile(
    r"(?<![\d.])(?:"
    # 국제 번호: +82 10-1234-5678, +1 (555) 123-4567
    rf"\+\d{{1,3}}{_SEP}(?:\(\d{{1,4}}\)|\d{{1,4}}){_SEP}\d{{3,4}}{_SEP}\d{{3,4}}"
    # 국내 번호: 휴대전화, 지역 번호, 인터넷 전화(070), 안심 번호(050x), 수신자 부담(080)
    rf"|\(?0(?:1[016-9]|2|[3-6][1-5]|70|80|50\d?)\)?{_SEP}\d{{3,4}}{_SEP}\d{{4}}"
    # 구분 기호가 있는 3-3-4 자리(북미 형식)
    r"|(?:\(\d{3}\)\s?|\d{3}[-.])\d{3}[-.]\d{4}"
    # 대표 번호. 1500-1600처럼 범위로 읽히는 수는 넣지 않는다.
    r"|1(?:522|533|544|566|577|588|599|644|661|666|670|688|811|833|855|877|899)-\d{4}"
    r")(?!\d)"
)


def search_query(question: str) -> str:
    """검색 서비스로 보내는 글. 이메일과 전화번호 형식을 지우고 앞뒤 공백만 뗀다. 글자·숫자가 남지 않으면 빈 글이다."""
    text = _PHONE.sub("", _EMAIL.sub("", question)).strip()
    return text if any(char.isalnum() for char in text) else ""


# --- 결과 거르기 (spec 4절) ---


@dataclass(frozen=True)
class WebResult:
    """거르기를 통과한 결과 하나. url은 검색이 준 주소 그대로이고 site는 확인한 호스트다."""

    title: str
    url: str
    site: str
    text: str


def _clean(value: Any) -> str:
    """DB에 넣을 수 없는 글자(NUL, 짝 없는 서로게이트)와 제어 문자를 뺀다. 글이 아니면 빈 글이다."""
    if not isinstance(value, str):
        return ""
    return "".join(
        char for char in value if char in "\n\t" or not (ord(char) < 32 or 127 <= ord(char) < 160 or 0xD800 <= ord(char) <= 0xDFFF)
    )


def site_of(url: str) -> str | None:
    """허용한 주소면 호스트(소문자)를, 아니면 None을 돌려준다(spec 4절 2번)."""
    # 브라우저는 \를 /로 읽고 공백·제어 문자를 지운다. 파서와 다르게 읽힐 수 있는 주소는 통째로 뺀다.
    if _clean(url) != url or "\\" in url or any(char.isspace() for char in url):
        return None
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "https" or "@" in parts.netloc or not parts.netloc.isascii() or port not in (None, 443):
        return None
    return parts.hostname if parts.hostname in ALLOWED_HOSTS else None


def clean_path(path: str) -> str:
    """퍼센트 인코딩을 풀고 .과 ..을 정리한 경로. 대소문자는 그대로 둔다."""
    # 두 번 감싼 인코딩(%252e)도 제외 경로를 피하지 못하게 바뀌지 않을 때까지 푼다. 풀 때마다 짧아지므로 끝난다.
    while (decoded := unquote(path)) != path:
        path = decoded
    segments: list[str] = []
    for segment in path.replace("\\", "/").split("/"):
        if segment == "..":
            if segments:
                segments.pop()
        elif segment not in ("", "."):
            segments.append(segment)
    return "/" + "/".join(segments)


def _excluded(site: str, path: str) -> bool:
    rule = _EXCLUDED_PATHS.get(site)
    return rule is not None and rule.match(path.lower() + "/") is not None


def _same_page_key(site: str, url: str) -> tuple[str, str, str]:
    """#뒤를 뺀 주소. 호스트의 대소문자와 기본 포트 표기 차이는 같은 주소로 본다."""
    parts = urlsplit(url)
    return site, parts.path or "/", parts.query


# --- 언어 (spec 4절 "언어 구분") ---

KOREAN, ENGLISH = "ko", "en"
_PREFERRED = frozenset({KOREAN, ENGLISH})
_LANGUAGES = frozenset(
    "ko en ja zh fr de es pt it nl pl ru tr sv da fi nb no cs hu uk vi th id ar he hi el ro bg ms fa bn ca hr sk sl sr "
    "lt lv et fil".split()
)
_REGIONS = frozenset(
    "us gb uk au ca ie nz sg in kr jp cn tw hk mo fr be ch lu de at li es mx ar co cl pe 419 pt br it nl pl ru tr se dk fi "
    "no cz hu ua vn th id sa ae il gr ro bg my ph hr sk si rs lt lv ee hans hant latn cyrl".split()
)
# 언어 코드가 아니지만 사이트가 언어 자리에 쓰는 나라 표기
_ALIASES = {"kr": "ko", "jp": "ja", "cn": "zh", "tw": "zh"}
# 경로 중간에 홀로 나와도 언어로 보는 코드(예: /doc/refman/8.0/ja/). es(AWS Elasticsearch)처럼 다른 뜻이 흔한 것은 뺀다.
_DEEP_CODES = frozenset({"ko", "en", "ja", "jp", "zh", "fr", "de", "pt", "ru"})
_LOCALE = re.compile(r"([a-z]{2,3})[-_]([a-z]{4}|[a-z]{2}|419)(?:[-_]([a-z]{2}))?")
_LANGUAGE_PARAMS = frozenset({"hl", "lang", "language", "locale"})


def _locale_language(value: str) -> str | None:
    """ko-kr, ja_jp, zh-hans-cn 같은 표시의 언어. 언어와 지역이 모두 목록에 있어야 한다."""
    match = _LOCALE.fullmatch(value)
    if match is None or match[1] not in _LANGUAGES or match[2] not in _REGIONS:
        return None
    return match[1] if match[3] is None or match[3] in _REGIONS else None


def _bare_language(value: str) -> str | None:
    return value if value in _LANGUAGES else _ALIASES.get(value)


def url_language(url: str) -> str | None:
    """주소에 적힌 언어. 없으면 None이다. 표시가 여럿이면 한국어·영어가 아닌 것을 따른다(잘못 받지 않는 쪽)."""
    parts = urlsplit(url)
    marks: list[str | None] = []
    for index, segment in enumerate(clean_path(parts.path).split("/")[1:]):
        marks.append(_locale_language(segment.lower()))
        # 한 낱말 코드는 소문자만 본다. www.w3.org/TR/은 터키어가 아니라 기술 보고서(Technical Reports)다.
        if segment == "tr" and parts.hostname == "www.w3.org":
            continue
        if index == 0 or segment in _DEEP_CODES:
            marks.append(_bare_language(segment))
    for name, value in parse_qsl(parts.query):
        if name.lower() in _LANGUAGE_PARAMS:
            marks.append(_locale_language(value.lower()) or _bare_language(value.lower()))
    found = [mark for mark in marks if mark is not None]
    return next((mark for mark in found if mark not in _PREFERRED), found[0] if found else None)


# 영어에만 있거나 영어에서 훨씬 잦은 낱말. in·a·an·on·as·or처럼 다른 언어에도 흔한 것은 넣지 않는다.
_ENGLISH_WORDS = frozenset(
    "the of is and to with this that these are from for by be been it its your you can which when where not will has have "
    "does if then than into between also they their".split()
)
# 로마자를 쓰는 다른 언어의 기능어. 영어 낱말보다 드물지 않으면 영어로 보지 않는다.
_OTHER_WORDS = frozenset(
    "le la les des du un une et est dans pour avec sur que qui par ce cette ou au aux sont pas "
    "der die das und ist ein eine einer mit für auf den dem von zu nicht werden wird sich im "
    "el los las del una para por con como se su es son "
    "o os da do dos em um uma não são ao na no nas "
    "il lo gli di che per della sono nel non dei alla "
    "de het een van en voor niet met zijn wordt op te "
    "och det att som för av är inte med til og af er ikke på "
    "w z na nie się jest do oraz przez ve bir bu için ile dan yang untuk dengan".split()
)
_WORD = re.compile(r"[^\W\d_]+")
_MIN_WORDS = 8
_MIN_ENGLISH_SHARE = 0.12
_MIN_ENGLISH_DISTINCT = 3


def text_language(text: str) -> str | None:
    """발췌의 언어. 한국어나 영어로 확인되지 않으면 None(판정 불명)이다."""
    letters = [char for char in text if char.isalpha()]
    if not letters:
        return None
    hangul = sum("가" <= char <= "힣" for char in letters)
    # 한국어 기술 문서에는 영어 용어와 코드가 섞인다. 다른 언어의 글에는 한글이 이만큼 나오지 않는다.
    if hangul / len(letters) >= 0.3:
        return KOREAN
    latin = sum(char.isascii() or "À" <= char <= "ɏ" for char in letters)
    if latin / len(letters) < 0.95:
        return None
    words = [word.lower() for word in _WORD.findall(text)]
    english = [word for word in words if word in _ENGLISH_WORDS]
    other = sum(word in _OTHER_WORDS for word in words)
    if (
        len(words) < _MIN_WORDS
        or len(set(english)) < _MIN_ENGLISH_DISTINCT
        or len(english) / len(words) < _MIN_ENGLISH_SHARE
        or other * 3 > len(english)
    ):
        return None
    return ENGLISH


def language_of(url: str, text: str) -> str | None:
    return url_language(url) or text_language(text)


def filter_results(raw: Iterable[Any]) -> list[WebResult]:
    """검색 결과를 spec 4절 순서로 거른다. 검색 순위를 유지하고, 개수는 자르지 않는다."""
    kept: list[WebResult] = []
    seen: set[tuple[str, str, str]] = set()
    for item in raw:
        if not isinstance(item, Mapping):
            continue
        title = " ".join(_clean(item.get("title")).split())[:MAX_WEB_TITLE_CHARS]
        text = _clean(item.get("text")).strip()[:MAX_WEB_EXCERPT_CHARS]
        url = item.get("url")
        if not title or not text or not isinstance(url, str) or not url:
            continue
        site = site_of(url)
        if site is None or _excluded(site, clean_path(urlsplit(url).path)):
            continue
        key = _same_page_key(site, url)
        if key in seen:
            continue
        seen.add(key)
        kept.append(WebResult(title=title, url=url, site=site, text=text))
    preferred = [result for result in kept if language_of(result.url, result.text) in _PREFERRED]
    return preferred or kept
