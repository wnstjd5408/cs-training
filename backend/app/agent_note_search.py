"""CS Agent 노트 임시 검색 (MEG-237, D1 T4 전 임시 예외, 기술 검토 v0.4 4절, API spec v0.2 0절·8절).

위키 검색(T4, MEG-238)이 붙기 전에는 공개 CS 노트 문단을 근거로 쓴다. retrieve 인터페이스(agent_retrieval)의 구현이다.

- 검색 범위(사용자 결정 2026-11-18): 역할과 관계없이 공개 노트(is_published = true)만 DB에서 읽는다. 운영자도 비공개
  노트는 근거로 쓰지 않는다. 운영자가 비공개 노트에서 질문해도(Q13) 그 선택 문장은 질문 문맥일 뿐이다.
- 문단 분할 [제안, 기술 검토 4절]: 제목(# ~ ######) 단위로 나눈다. 절이 1,500자를 넘으면 단락(빈 줄) 경계에서 다시 나눈다.
  자르지 않는다. 단락 하나가 1,500자를 넘을 때만 줄 경계로, 줄 하나가 넘을 때만 1,500자씩 나눈다(드문 경우의 대비).
  코드 블록 안의 # 줄과 빈 줄은 경계로 보지 않는다.
- 전처리 [제안]: 모델에 보내기 전에 note-image: 이미지 문법은 대체 글([그림: 대체 글])로 바꾼다. 코드·Mermaid 블록은 남긴다.
  이렇게 만든 문단 원문이 모델이 보는 글이고 인용 당시 원문(paragraph_snapshot)으로 저장된다.
- 선택 문맥 제외(사용자 결정 2026-11-18): 대화의 선택 문장이 든 문단은 검색 결과에서 뺀다. 같은 노트의 다른 문단은
  근거로 쓴다 [판정 방식은 제안]. 선택을 저장한 개정이 지금 노트 개정과 같으면 선택 위치(start·end)와 겹치는 문단을
  뺀다. 개정이 다르면 "문단 안에 선택 원문이 들어 있는가"로 본다(여러 문단에 걸친 선택은 줄마다 본다).
- 검색 [제안]: 백엔드가 공개 노트를 모두 읽어 Python에서 키워드로 점수를 매긴다. 새 SQL 함수는 없다. 노트가 늘면 T4에서
  다시 정한다. 질문의 낱말이 하나라도 들어 있는 문단만 후보다. 선택 문맥·주제·직전 질문의 낱말은 순서를 정하는 데만
  쓴다. 질문에 낱말이 없으면(빠른 질문 칩 등) 문맥 낱말로 찾는다.
- 후속 질문 [제안, MEG-444]: 앞말을 가리키거나("그건 왜 그래요?") 주제어가 없는 질문("그럼 단점은요?")은 주제를 말한 앞
  질문의 낱말로 찾는다. 규칙은 search_words에 있고 위키 검색과 평가 도구가 함께 쓴다.

로그에는 단계와 개수만 남긴다. 질문·노트 원문은 남기지 않는다(spec 8절).
"""

import logging
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any

from app.agent_output import MAX_PARAGRAPH_CHARS, MAX_PARAGRAPHS
from app.agent_retrieval import Paragraph, RetrievalContext
from app.auth import SessionUser
from app.glossary_spans import code_mask, fenced_mask
from app.supabase import SupabaseClient

logger = logging.getLogger("app.agent")

SOURCE_KIND = "note"
RETRIEVAL_VERSION = "note-keyword-v2"
# 문단 상한(코드포인트, Q4 임시값). 저장 전 거르기(usable_paragraphs)와 같은 값이어야 문단이 잘리지 않고, E32가 지금
# 문단과 인용 당시 원문을 비교할 수 있다. 그래서 agent_output의 값을 그대로 쓴다.
MAX_CHUNK_CHARS = MAX_PARAGRAPH_CHARS
# 한 번에 돌려주는 문단 수(프롬프트에 넣는 근거 문단 상한과 같다).
MAX_RESULTS = MAX_PARAGRAPHS
# 여러 줄 선택을 줄마다 볼 때, 이보다 짧은 줄은 보지 않는다(목록 표시 같은 짧은 줄이 다른 문단에 우연히 들어 있을 수 있다).
MIN_SELECTION_LINE_CHARS = 10
# 문맥(선택 문장·주제·직전 질문) 낱말의 가중치. 질문 낱말은 1이다. 제안값이다.
CONTEXT_WEIGHT = 0.3
# 앞 주제와 새 낱말을 함께 말한 후속 질문에서, 새 낱말이 든 문단에 남겨 두는 자리 수. 제안값이다.
NEW_TOPIC_RESULTS = 2
# 제목·절 이름에 낱말이 있을 때 더하는 점수, 본문에서 셀 최대 횟수. 제안값이다.
TITLE_BONUS = 2
MAX_COUNT = 3

_HEADING = re.compile(r" {0,3}#{1,6}")
# ![대체 글](note-image:키 "제목"). 대체 글 안의 \] 이스케이프와 따옴표 제목도 받는다. 대체 글에 [를 넣지 않아 시도마다
# 다음 [에서 멈춘다(본문 길이의 제곱으로 느려지지 않게).
_NOTE_IMAGE = re.compile(r'!\[((?:[^\[\]\\]|\\.)*)\]\(\s*note-image:[^)\s]*(?:\s+"[^"]*")?\s*\)')
_BARE_NOTE_IMAGE = re.compile(r"note-image:[^\s)]*")
_SPACES = re.compile(r"\s+")
_WORDS = re.compile(r"[a-z0-9][a-z0-9+#]*|[가-힣]+")
_LATIN = re.compile(r"[a-z0-9+#]+")

# 질문에 흔히 붙는 말. 낱말로 세지 않는다. 제안값이다.
_STOPWORDS = frozenset(
    {
        "방금", "설명", "자세히", "쉽게", "예시", "예를", "들어", "주세요", "알려", "알려줘", "뭐야", "뭐예요", "무엇",
        "무엇인가요", "무엇인지", "어떻게", "어떤", "언제", "어디", "누가", "이것", "그것", "저것", "이거", "그거", "저거",
        "대해", "대해서", "관련", "관해", "정리", "질문", "답변", "내용", "있나요", "있어", "있어요", "없어", "하나요",
        "되나요", "인가요", "경우", "그럼", "그러면", "그리고", "또는", "그래서", "다시", "한번", "조금", "이유", "뜻",
        "의미", "뭔가요", "뭘까", "뭐지", "the", "is", "are", "what", "how", "why", "of", "to", "in", "and", "or",
        "for",
    }
)
# 낱말 끝의 조사·어미. 긴 것부터 뗀다. 떼고 남은 말이 2글자 이상일 때만 뗀다. 제안값이다.
_SUFFIXES = tuple(
    sorted(
        {
            "은요", "는요", "이란", "란", "이라는", "라는", "이라고", "라고", "에서는", "에서", "에게", "으로는", "으로", "로는", "로",
            "은", "는", "이", "가", "을", "를", "의", "와", "과", "도", "만", "까지", "부터", "보다", "처럼", "이야",
            "야", "이에요", "예요", "인가요", "인가", "일까요", "일까", "이고", "하고", "하는", "하면", "해서", "해줘",
            "해주세요", "해요", "해", "하나요", "한다", "이다", "에는", "에", "께서", "이나", "나", "랑", "이랑",
        },
        key=len,
        reverse=True,
    )
)


# --- 문단 분할과 전처리 ---


def replace_images(text: str) -> str:
    """코드 밖의 note-image: 이미지 문법을 대체 글로 바꾼다. 남은 note-image: 토큰은 지운다. 코드 안은 그대로 둔다."""
    mask = code_mask(text)
    out: list[str] = []
    last = 0
    for match in _NOTE_IMAGE.finditer(text):
        if mask[match.start()]:
            continue
        alt = _SPACES.sub(" ", match.group(1)).strip()
        out.append(text[last : match.start()])
        out.append(f"[그림: {alt}]" if alt else "[그림]")
        last = match.end()
    out.append(text[last:])
    replaced = "".join(out)
    mask = code_mask(replaced)
    return _BARE_NOTE_IMAGE.sub(lambda m: m.group(0) if mask[m.start()] else "", replaced)


@dataclass(frozen=True)
class NoteChunk:
    """노트 본문을 나눈 문단 하나. section은 속한 제목(첫 제목 앞이면 None), text는 전처리한 원문이다.

    start·end는 원래 본문(body_markdown, 줄바꿈을 바꾸기 전) 안에서 이 문단이 차지하는 [시작, 끝) 위치다. 절의 첫 문단은
    제목 줄부터 센다. 선택 문맥의 위치(start·end)와 겹치는지 보는 데 쓴다.
    """

    section: str | None
    text: str
    start: int = 0
    end: int = 0


def _normalize(body: str) -> tuple[str, list[int]]:
    """\\r\\n·\\r을 \\n으로 바꾼 글과, 바꾼 글의 위치 → 원래 위치 표(끝 위치 포함)."""
    if "\r" not in body:
        return body, list(range(len(body) + 1))
    out: list[str] = []
    positions: list[int] = []
    index = 0
    while index < len(body):
        char = body[index]
        positions.append(index)
        if char == "\r":
            out.append("\n")
            index += 2 if body.startswith("\r\n", index) else 1
        else:
            out.append(char)
            index += 1
    positions.append(len(body))
    return "".join(out), positions


def _lines(text: str) -> list[tuple[int, str]]:
    """(줄 시작 위치, 줄 내용). 줄바꿈은 뺀다."""
    out, start = [], 0
    for line in text.split("\n"):
        out.append((start, line))
        start += len(line) + 1
    return out


def _heading_text(line: str) -> str | None:
    """ATX 제목 줄이면 제목 글(닫는 # 제외), 아니면 None. 정규식 되짚기가 줄 길이에 비례하도록 끝 공백은 Python에서 지운다."""
    match = _HEADING.match(line)
    if match is None:
        return None
    rest = line[match.end():]
    if rest and rest[0] not in " \t":
        return None
    text = rest.strip(" \t")
    trimmed = text.rstrip("#")
    if trimmed != text and (not trimmed or trimmed[-1] in " \t"):
        text = trimmed.rstrip(" \t")
    return text


@dataclass
class _Block:
    lines: list[str]
    start: int
    end: int


def _sections(body: str) -> list[tuple[str | None, int, list[_Block]]]:
    """본문을 (제목, 제목 줄 시작 위치, 단락 목록)으로 나눈다. 위치는 body 안의 위치다.

    코드 블록(펜스) 안의 # 줄과 빈 줄은 경계가 아니다. 인라인 코드는 줄 구조보다 늦게 읽히므로(CommonMark) 경계 판정에
    쓰지 않는다.
    """
    mask = fenced_mask(body)
    sections: list[tuple[str | None, int, list[_Block]]] = [(None, 0, [])]
    block: _Block | None = None

    def close() -> None:
        nonlocal block
        if block is not None:
            sections[-1][2].append(block)
            block = None

    for start, line in _lines(body):
        in_code = start < len(mask) and mask[start]
        if not in_code:
            heading = _heading_text(line)
            if heading is not None:
                close()
                sections.append((heading or None, start, []))
                continue
            if not line.strip():
                close()
                continue
        if block is None:
            block = _Block([], start, start)
        block.lines.append(line)
        block.end = start + len(line)
    close()
    return [section for section in sections if section[2]]


def _split_long(text: str) -> list[str]:
    """MAX_CHUNK_CHARS를 넘는 단락 하나를 줄 경계에서, 줄 하나가 넘으면 글자 수로 나눈다(드문 경우)."""
    pieces: list[str] = []
    current = ""
    for line in text.split("\n"):
        while len(line) > MAX_CHUNK_CHARS:
            if current:
                pieces.append(current)
                current = ""
            pieces.append(line[:MAX_CHUNK_CHARS])
            line = line[MAX_CHUNK_CHARS:]
        candidate = f"{current}\n{line}" if current else line
        if len(candidate) > MAX_CHUNK_CHARS:
            pieces.append(current)
            current = line
        else:
            current = candidate
    if current:
        pieces.append(current)
    return [piece for piece in pieces if piece.strip()]


def note_chunks(body: str) -> list[NoteChunk]:
    """노트 본문을 근거 문단으로 나눈다. 같은 본문이면 언제나 같은 결과다(E32가 현재 문단과 인용 당시 문단을 비교한다).

    한 단락을 줄·글자 수로 나눈 조각은 모두 그 단락 전체의 위치를 갖는다(조각 경계에 걸친 선택도 빠지게).
    """
    normalized, positions = _normalize(body)
    chunks: list[NoteChunk] = []
    for section, heading_start, blocks in _sections(normalized):
        current, low, high = "", heading_start, heading_start
        for block in blocks:
            paragraph = replace_images("\n".join(block.lines)).strip("\n")
            if not paragraph.strip():
                continue
            for piece in [paragraph] if len(paragraph) <= MAX_CHUNK_CHARS else _split_long(paragraph):
                candidate = f"{current}\n\n{piece}" if current else piece
                if len(candidate) > MAX_CHUNK_CHARS:
                    chunks.append(NoteChunk(section, current, positions[low], positions[high]))
                    current, low = piece, block.start
                else:
                    current = candidate
                high = block.end
        if current:
            chunks.append(NoteChunk(section, current, positions[low], positions[high]))
    return chunks


# --- 선택 문맥 제외 ---


def _normal(text: str) -> str:
    return _SPACES.sub(" ", text).strip()


def selection_pieces(selection: str) -> list[str]:
    """선택 원문에서 문단 안에 들어 있는지 볼 조각. 선택 전체와, 여러 줄이면 제목이 아닌 긴 줄 각각이다."""
    processed = replace_images(selection)
    pieces = []
    whole = _normal(processed)
    if whole:
        pieces.append(whole)
    lines = [line for line in processed.split("\n") if line.strip()]
    if len(lines) > 1:
        for line in lines:
            piece = _normal(line)
            if _heading_text(line) is None and len(piece) >= MIN_SELECTION_LINE_CHARS and piece not in pieces:
                pieces.append(piece)
    return pieces


def holds_selection(chunk_text: str, pieces: Sequence[str]) -> bool:
    """문단에 선택 원문(조각)이 들어 있거나, 문단 전체가 선택 안에 들어 있는가."""
    text = _normal(chunk_text)
    if not text:
        return False
    return any(piece in text for piece in pieces) or (bool(pieces) and text in pieces[0])


@dataclass(frozen=True)
class _Selection:
    """노트 하나에 걸린 선택 문맥 하나. span은 (개정, 시작, 끝)이고 모르면 None이다."""

    pieces: list[str]
    span: tuple[int, int, int] | None


def _selected(chunk: NoteChunk, revision: int, selection: _Selection) -> bool:
    """이 문단이 선택 문장이 든 문단인가.

    선택을 저장한 개정과 지금 개정이 같으면 위치가 겹치는지로 본다. 짧은 선택(낱말 하나)이 같은 노트의 다른 문단까지
    빼지 않게 하기 위해서다. 개정이 다르면 위치를 믿을 수 없으므로 "문단 안에 선택 원문이 들어 있는가"로 본다.
    """
    if selection.span is not None and selection.span[0] == revision:
        _, start, end = selection.span
        return chunk.start < end and start < chunk.end
    return holds_selection(chunk.text, selection.pieces)


# --- 키워드 점수 ---


def _strip_suffix(word: str) -> str:
    for suffix in _SUFFIXES:
        if word.endswith(suffix) and len(word) - len(suffix) >= 2:
            return word[: -len(suffix)]
    return word


def keywords(text: str) -> list[str]:
    """검색 낱말(소문자, 중복 없음, 나온 순서). 한글 낱말은 끝의 조사·어미를 하나 뗀다. 2글자 미만과 흔한 말은 뺀다."""
    out: list[str] = []
    for word in _WORDS.findall(text.lower()):
        if word in _STOPWORDS:
            continue
        if "가" <= word[0] <= "힣":
            word = _strip_suffix(word)
        if len(word) < 2 or word in _STOPWORDS or word in out:
            continue
        out.append(word)
    return out


# 혼자서는 주제를 알 수 없는 말. 이런 말만 있는 질문은 후속 질문으로 본다. 낱말 전체가 맞을 때만 센다("사용자", "구조체"는
# 주제어다). 제안값이다.
_GENERIC_NOUNS = (
    "차이|차이점|공통점|장점|단점|장단점|특징|방식|방법|원리|구조|종류|문제|문제점|이유|원인|결과|과정|순서|"
    "개념|기능|용도|상황|부분|요약|비교|추천|사용|필요|이해|예시|예제|사례|관계|둘|중|무슨|어느|어떤|얼마나|각각|전부|"
    "모두|가장|제일|정말|진짜|보통|실제|실제로|먼저|마지막|하나|가지|그중|그때|아까|방금|앞|위|여기|거기|근데|그런데|"
    "그러니까|혹시|그냥|이제|그건|그게|그거|이건|이게|이거|저건|저게|그것|이것|이런|그런|저런|아니라|별개|별개로|개|감사|감사합니다|감사해요|고마워요|고맙습니다|안녕하세요|그렇군요|오케이|왜요|왜죠|왜|뭐|뭘|뭔|뭐부터|거|거죠|거예요|쪽"
)
_GENERIC_STEMS = (
    "그렇|그래|그러|이렇|이래|빠르|빨라|빠른|느리|느려|느린|좋|나쁘|나빠|쓰|써|쓸|쓴|다르|달라|다른|중요|어렵|어려|쉽|쉬|"
    "짧|길|간단|자세|말|보여|알려|알겠|알|궁금|비슷|같|생기|생겨|일어나|맞|모르|몰라|해|하|할|한|했|되|돼|된|될|됐|있|없|"
    "사용|필요|이해|비교|요약|추천|설명|정리"
)
_GENERIC = re.compile(
    # 한 글자 어간과 어미가 우연히 만든 CS 낱말은 주제어다.
    r"(?!(?:쓰기|해지|하한|한도|말단|거점|비교기|추천기|요약기)(?:은|는|이|가|을|를|도|의)?$)(?:"
    rf"(?:{_GENERIC_NOUNS})(?:이에요|예요|인가요|이죠|이랑|랑|하고|부터|까지|보다|처럼|마다|은|는|이|가|을|를|도|만|의|에|로|으로|"
    rf"와|과|요|이요|은요|는요|이나|나|에서|에서는|에는|점)?"
    rf"|(?:{_GENERIC_STEMS})(?:하|되|해|돼|했|됐|한|할|된|될|시켜|었|았|였|겠|아|어|여|는|은|을|ㄹ)*"
    rf"(?:게|고|지|지만|면|니까|서|도|야|려면|기|는데|은데|데|줘|주세요|줄래요|줄|나|까|까요|나요|가요|죠|지요|요|다|거|건|걸|거예요|"
    rf"건가요|건데|뜻|뜻이에요|래요|래|세요|습니다|네요|던|으면|으니까|져요|지나요)?)"
)
# 어느 노트에나 나오는 말. 다른 주제어와 함께 쓰면 용어의 일부라 남긴다("흐름 제어"). 제안값이다.
_COMMON = re.compile(
    r"(?:흐름|전체|핵심|실무|주의점)(?:이에요|예요|은|는|이|가|을|를|만|의|에|에서|에서는|으로)?"
    r"|(?:동작|작동)(?:은|는|이|을|의|하|해|한|할|했|되|돼)*(?:나요|까요|가요|죠|지|요|다|고|면|는지|는데|기)?"
)
# 앞말을 가리키는 말. "이 노트"처럼 주제가 아니라 화면을 가리키는 말과 "두 개의 스레드"의 "두 개"는 넣지 않는다. 제안값이다.
_REFERENCE = re.compile(
    r"(?<![가-힣])(?:"
    r"[그이저](?:건|게|거|것|걸|렇게)(?![가-힣])"
    r"|[그이저](?:거|것)(?:은|는|이|가|을|를|도|만|의|로|으로|랑|이랑|하고|와|과|보다|처럼|부터|까지|에|에서)(?![가-힣])"
    r"|[그이저] ?(?:둘|방식|방법|개념|기술|기능|과정|구조|상황|경우|문제|차이|부분|특징|원리|단계|중에|중에서)"
    r"|그 ?(?:쪽|때|말)|[그이저]런 ?(?:건|게|거|것|걸)|그런(?![가-힣])"
    r"|(?:앞에서|앞서|위에서|거기서|거기)(?![가-힣])|(?:방금|아까) ?(?:말|설명|얘기|이야기|답)"
    r")"
)
# "둘"은 같은 질문 안의 말을 가리킬 수 있다("프로세스와 스레드 둘 중 뭐가 빨라요?"). 앞에 주제어가 없을 때만 앞말로 본다.
_PAIR = re.compile(r"(?<![가-힣])둘 ?(?:중|다|은|의|이|을|사이)")
# 한 질문을 절로 나누는 자리. 앞 주제를 끊는 말("그거 말고", "그건 알겠어요") 뒤에서도 나눈다.
_CLAUSES = re.compile(
    r"[?!,;\n]+|\.(?=\s|$)"
    r"|(?<=겠고|했고|었고|았고|됐고|되고|있고|없고|는데|은데|한데|된데|인데|지만|말고|빼고)\s+"
    r"|(?<=아니라|별개로|겠어요|했어요|됐어요|았어요|었어요|마워요|합니다|습니다)\s+"
)


def topic_words(text: str) -> list[str]:
    """주제를 알 수 있는 낱말만. 어느 주제에나 쓰는 말(단점, 방식, 빨라요)은 뺀다."""
    words = [word for word in keywords(text) if not _GENERIC.fullmatch(word)]
    return [] if all(_COMMON.fullmatch(word) for word in words) else words


def _refers_back(question: str) -> bool:
    """앞 질문을 봐야 주제를 알 수 있는 질문인가."""
    # 주제어가 처음 나온 절만 본다. 그 절에 가리키는 말이 없으면 새 주제를 말한 것이다("그건 알겠고 인덱스는 뭐예요?").
    # 그 뒤에 나온 가리키는 말은 이 질문 안의 말을 가리킨다("인덱스를 만들면, 그걸 언제 써요?").
    for clause in _CLAUSES.split(question):
        if topic_words(clause):
            pair = _PAIR.search(clause)
            return bool(_REFERENCE.search(clause)) or (pair is not None and not topic_words(clause[: pair.start()]))
    return True


def _recent_topic(questions: Sequence[str]) -> list[str]:
    """주제를 말한 가장 가까운 앞 질문의 낱말. 그 사이의 후속 질문에 나온 낱말도 함께 쓴다."""
    words: list[str] = []
    for question in reversed(questions):
        # 질문마다 고른다. 합쳐서 고르면 후속 질문의 "동작"이 앞 질문의 주제어 덕에 남는다.
        words += topic_words(question)
        if not _refers_back(question):
            break
    return list(dict.fromkeys(words))


@dataclass(frozen=True)
class SearchWords:
    """질문과 대화 문맥에서 고른 검색 낱말.

    asked나 earlier가 하나라도 든 문단만 후보다. earlier는 후속 질문이 가리키는 앞 주제의 낱말이다. around는 순서만 바꾼다.
    opening은 대화를 연 항목(wiki_ref)을 가리키는 질문인가다: 질문에도 앞 질문에도 주제어가 없다.
    """

    asked: list[str]
    earlier: list[str]
    around: list[str]
    opening: bool

    def score(self, body: str, head: str) -> tuple[float, float, bool]:
        """(후보인지 정하는 점수, 순서를 정하는 점수, 질문의 낱말이 제목이나 절 이름에 있는가). 앞 점수가 0이면 후보가 아니다."""
        main = _score(self.asked, body, head)
        # 본문에만 든 낱말은 세지 않는다. "그건 어떻게 동작해요?"의 "동작"은 새 주제가 아니다.
        new = any(_count(word, head) for word in self.asked if not _COMMON.fullmatch(word))
        if self.earlier:
            # 질문이 새 낱말도 말했으면 앞 주제의 낱말 수가 많다는 이유로 그 낱말을 밀어내지 않게 한다.
            weight = min(1.0, len(self.asked) / len(self.earlier)) if self.asked else 1.0
            main += weight * _score(self.earlier, body, head)
        return main, main + CONTEXT_WEIGHT * _score(self.around, body, head), new

    def keep_new[T](self, ranked: list[tuple[T, bool]]) -> list[T]:
        """점수 순 결과의 앞 MAX_RESULTS자리에 질문의 새 낱말을 다루는 문단을 NEW_TOPIC_RESULTS개까지 남긴다.

        앞 주제의 문단이 많아도 "그거랑 인덱스는 뭐가 달라요?"의 인덱스 근거가 밀려나지 않게 한다. ranked는 (값, 질문의
        낱말이 제목이나 절 이름에 있는가)다. 상한이 달라도 앞자리 순서가 같도록 전체 순서를 바꾼다.
        """
        top, rest = ranked[:MAX_RESULTS], ranked[MAX_RESULTS:]
        if self.asked and self.earlier:
            missing = NEW_TOPIC_RESULTS - sum(new for _, new in top)
            moved = [index for index, (_, new) in enumerate(rest) if new][: max(missing, 0)]
            if moved:
                old = [index for index, (_, new) in enumerate(top) if not new][-len(moved):]
                out = [top[index] for index in old]
                top = [row for index, row in enumerate(top) if index not in old] + [rest[index] for index in moved]
                rest = out + [row for index, row in enumerate(rest) if index not in moved]
        return [value for value, _ in [*top, *rest]]


def search_words(question: str, context: RetrievalContext) -> SearchWords:
    """검색 낱말을 고른다. 노트·위키 검색과 평가 도구가 함께 쓴다."""
    asked = keywords(question)
    named = topic_words(question)
    context_words = keywords(
        "\n".join([*context.selection_texts, context.topic_label, *context.recent_questions[-1:]])
    )
    earlier: list[str] = []
    recent: list[str] = []
    if _refers_back(question):
        # 이 질문에 붙인 선택 문장 → 앞 질문이 말한 주제 → 대화의 선택 문장 → 주제 이름 순서로 가리키는 말을 찾는다.
        attached = topic_words("\n".join(context.asked_selection_texts))
        recent = [] if attached else _recent_topic(context.recent_questions)
        found = attached or recent or topic_words("\n".join(context.selection_texts)) or topic_words(context.topic_label)
        if found:
            asked, earlier = named, [word for word in found if word not in named]
    if not asked and not earlier:
        # 질문에도 앞 대화에도 주제어가 없으면 문맥 낱말로 찾는다.
        asked = context_words
    main = {*asked, *earlier}
    around = [word for word in dict.fromkeys([*keywords(question), *context_words]) if word not in main]
    return SearchWords(asked, earlier, around, not named and not recent)


def _count(word: str, text: str) -> int:
    """text에 word가 나온 횟수. 영문·숫자 낱말은 낱말 단위로 센다(put이 output 안에서 세지지 않게). 한글은 조사가 붙으므로
    부분 문자열로 센다."""
    if _LATIN.fullmatch(word):
        return len(re.findall(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])", text))
    return text.count(word)


def _score(words: Iterable[str], body: str, head: str) -> float:
    total = 0.0
    for word in words:
        count = min(_count(word, body), MAX_COUNT)
        bonus = TITLE_BONUS if _count(word, head) else 0
        total += count + bonus
    return total


@dataclass(frozen=True)
class _Candidate:
    note_id: int
    index: int
    paragraph: Paragraph
    body: str
    head: str
    # 선택 문맥에 쓰인 문단인가. keep_selected로 남겼을 때만 True가 있다(하이브리드 검색의 해시 대조용, MEG-306).
    selected: bool = False


def _candidates(
    notes: Iterable[dict[str, Any]], excluded: dict[int, list[_Selection]], *, keep_selected: bool = False
) -> list[_Candidate]:
    """공개 노트 행을 근거 후보 문단으로 바꾼다. 선택 문맥에 쓰인 문단은 뺀다.

    keep_selected면 빼지 않고 selected 표시만 한다. 하이브리드 검색이 "지금 노트에 있는 문단인가"와 "선택 문맥이라 빼는
    문단인가"를 나눠 세는 데 쓴다. 표시된 문단을 근거로 쓰면 안 된다.
    """
    out = []
    for note in notes:
        note_id = note["id"]
        title = note.get("title") or ""
        if not title.strip() or not isinstance(note.get("body_markdown"), str):
            continue
        selections = excluded.get(note_id, [])
        revision = note["revision"]
        for index, chunk in enumerate(note_chunks(note["body_markdown"])):
            selected = any(_selected(chunk, revision, selection) for selection in selections)
            if selected and not keep_selected:
                continue
            paragraph = Paragraph(
                source_kind=SOURCE_KIND,
                source_id=str(note_id),
                revision=str(note["revision"]),
                title=title,
                text=chunk.text,
                section=chunk.section,
            )
            head = f"{title}\n{chunk.section or ''}".lower()
            out.append(_Candidate(note_id, index, paragraph, chunk.text.lower(), head, selected))
    return out


def selections_by_note(context: RetrievalContext) -> dict[int, list[_Selection]]:
    """대화의 선택 문맥을 노트별로 묶는다. 그 문단을 검색에서 빼는 데 쓴다."""
    excluded: dict[int, list[_Selection]] = {}
    spans = context.selection_spans if len(context.selection_spans) == len(context.selection_texts) else ()
    for index, (note_id, text) in enumerate(zip(context.selection_note_ids, context.selection_texts, strict=False)):
        span = spans[index] if spans else None
        if span is not None and span[0] != note_id:
            span = None
        pieces = selection_pieces(text)
        if pieces or span is not None:
            excluded.setdefault(note_id, []).append(_Selection(pieces, span[1:] if span else None))
    return excluded


def rank_candidates(
    candidates: Iterable[_Candidate], question: str, context: RetrievalContext, limit: int
) -> list[_Candidate]:
    """후보 문단을 키워드 점수 순으로 최대 limit개 고른다(note-keyword-v2의 점수 규칙)."""
    words = search_words(question, context)
    scored = []
    for candidate in candidates:
        main, total, new = words.score(candidate.body, candidate.head)
        if main <= 0:
            continue
        scored.append((-total, candidate.note_id, candidate.index, candidate, new))
    # 점수가 같으면 노트 id, 문단 순서로 정한다(같은 입력이면 같은 결과).
    scored.sort(key=lambda row: row[:3])
    return words.keep_new([(row[3], row[4]) for row in scored])[:limit]


def search_notes(notes: Iterable[dict[str, Any]], question: str, context: RetrievalContext) -> list[Paragraph]:
    """공개 노트 행(id·revision·title·body_markdown)에서 질문에 맞는 문단을 점수 순으로 최대 MAX_RESULTS개 고른다."""
    candidates = _candidates(notes, selections_by_note(context))
    return [candidate.paragraph for candidate in rank_candidates(candidates, question, context, MAX_RESULTS)]


class NoteRetriever:
    """D1 노트 임시 검색. 공개 노트만 읽는다(역할 무관). 권한 확인은 DB 조회의 is_published 필터가 맡는다."""

    version = RETRIEVAL_VERSION
    source_kind = SOURCE_KIND

    def __init__(self, supabase: SupabaseClient):
        self._supabase = supabase

    def retrieve(self, user: SessionUser, question: str, context: RetrievalContext) -> Sequence[Paragraph]:
        notes = self._supabase.list_published_note_bodies()
        paragraphs = search_notes(notes, question, context)
        logger.info("stage=retrieve notes=%d paragraphs=%d", len(notes), len(paragraphs))
        return paragraphs
