from fastapi import FastAPI

from app import (
    accounts,
    agent,
    agent_sources,
    agent_turns,
    agent_web_status,
    admin_glossary,
    admin_notes,
    admin_reports,
    ai_explain,
    eval_staging,
    glossary,
    notes,
    quiz,
    quiz_answers,
    quiz_followups,
    quiz_recall,
    reports,
)
from app.common import install_common_layer
from app import favorites, recent_notes

app = FastAPI(title="CS Training API")
# 엔드포인트 라우터는 prefix="/api"로 만들어 여기에 붙인다. 공통 헤더·Origin 검사는 /api 아래에만 적용한다.
install_common_layer(app)
app.include_router(accounts.router)
app.include_router(eval_staging.router)
app.include_router(notes.router)
app.include_router(glossary.router)
app.include_router(ai_explain.router)
app.include_router(admin_glossary.router)
app.include_router(admin_notes.router)
app.include_router(admin_reports.router)
app.include_router(quiz.router)
app.include_router(quiz_answers.router)
app.include_router(quiz_followups.router)
app.include_router(quiz_recall.router)
app.include_router(reports.router)
app.include_router(favorites.router)
app.include_router(recent_notes.router)
app.include_router(agent.router)
app.include_router(agent_turns.router)
app.include_router(agent_sources.router)
app.include_router(agent_web_status.router)


@app.get("/health", include_in_schema=False)
@app.get("/api/health", summary="API server liveness")
def health() -> dict[str, str]:
    """API 서버 응답만 확인한다. DB·Auth·AI 연결을 검사하지 않는다."""
    return {"status": "ok"}
