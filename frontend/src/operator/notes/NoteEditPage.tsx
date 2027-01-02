// F5-1b 노트 수정 / F5-1d 새 노트(MEG-80). 제목·작성일·본문을 쓰고 저장하거나 삭제한다.
// 과목·상위 노트·출처 링크는 확정 대기라 넣지 않는다. 이미지는 이 화면에서 올리지 않는다.
// MEG-322: 저장·취소는 위쪽 고정 막대에 두고(Ctrl/Cmd+S 저장), 저장하지 않은 내용은 이 브라우저에 초안으로 보관한다.
// 화면은 캔버스 Version 168 승인본(F5-1b-v3-*)을 따른다.
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { isApiError } from '../../api/client.ts'
import { Button, StateMessage, TextField } from '../../components/index.ts'
import { operatorPaths } from '../../routes/paths.ts'
import { MarkdownEditor } from '../editor/MarkdownEditor.tsx'
import { ViewSwitch } from '../editor/ViewSwitch.tsx'
import { useEditorMode } from '../editor/useEditorMode.ts'
import { useMaintenance } from '../../maintenance/useMaintenance.ts'
import { useOperatorApi } from '../useOperatorApi.ts'
import { DateField } from './DateField.tsx'
import { checkDate, todayInKorea } from './dates.ts'
import { NoteDeleteDialog } from './NoteDeleteDialog.tsx'
import { NoteDraftDialog } from './NoteDraftDialog.tsx'
import { allowDrafts, readDraft, registerDraftFlush, removeDraft, writeDraft } from './noteDrafts.ts'
import type { NoteDraft } from './noteDrafts.ts'
import { BODY_MAX, TITLE_MAX, deleteNote, getNote, saveNote } from './notesApi.ts'
import type { OperatorNote } from './notesApi.ts'
import styles from './Notes.module.css'

// 화면 문구. 실패·충돌 안내는 목업에 화면이 없어 임시 문구다(문구 미정, 확정되면 이 한 곳만 고친다).
const MESSAGES = {
  required: '제목, 작성일, 본문을 입력해 주세요.',
  saveFailed: '저장하지 못했어요. 잠시 뒤에 다시 시도해 주세요.',
  deleteFailed: '노트를 삭제하지 못했어요. 잠시 뒤에 다시 시도해 주세요.',
  // 저장하려는 사이 다른 곳에서 노트가 바뀌었다(409 stale_revision). 입력은 그대로 남아 있다.
  conflict: '이 노트가 다른 곳에서 바뀌었어요. 입력한 내용은 그대로 남아 있어요. 다시 불러오면 최신 내용으로 바뀌고 지금 입력한 내용은 사라져요.',
  reload: '다시 불러오기',
  noticeEdit: '저장하면 이 노트로 만든 AI 설명은 더 이상 보이지 않아요.',
  // 저장 막대·초안(MEG-322, 캔버스 Version 168)
  saveBar: '저장 막대',
  save: '저장',
  saving: '저장하는 중…',
  saveShortcut: '저장 (Ctrl+S)',
  cancel: '취소',
  statusClean: '변경 없음',
  statusSaving: '저장하는 중이에요',
  statusDirty: '저장 안 됨',
  statusKept: (time: string) => `초안 보관됨 ${time}`,
  draftTitle: '저장하지 않은 초안이 있어요',
  draftWhen: (when: string) => `${when}에 이 브라우저에 보관한 내용이에요. 지금 칸에는 서버에 저장된 내용이 보여요.`,
  draftWhenNew: (when: string) => `${when}에 이 브라우저에 보관한 내용이에요.`,
  draftChanged: '초안을 보관한 뒤 이 노트가 다른 곳에서 바뀌었어요. 초안을 지우고 최신 내용으로 쓰려면 「버리기」를, 초안으로 계속 쓰려면 「이어서 쓰기」를 누르세요. 이어서 쓰고 저장하면 충돌 안내가 나와요.',
  draftResume: '이어서 쓰기',
  draftDiscard: '버리기',
  imageHint: '이미지는 이 화면에서 올리지 않아요. 가져오기로만 들어와요.',
  saved: '노트를 저장했어요.',
  deleted: '노트를 삭제했어요.',
} as const

type Load = { key: string; note: OperatorNote | null } | { key: string; state: 'notFound' | 'failed' }

export default function NoteEditPage() {
  const { noteId } = useParams()
  const creating = noteId === undefined
  const operatorFetch = useOperatorApi()
  const { handleMaintenance } = useMaintenance()
  const [attempt, setAttempt] = useState(0)
  const [load, setLoad] = useState<Load | null>(null)

  const key = `${noteId ?? 'new'}:${attempt}`
  const current = creating ? { key, note: null } : load?.key === key ? load : null

  useEffect(() => {
    if (noteId === undefined) return
    let live = true
    getNote(operatorFetch, Number(noteId)).then(
      (note) => live && setLoad({ key: `${noteId}:${attempt}`, note }),
      (failure) => live && !handleMaintenance(failure) && setLoad({ key: `${noteId}:${attempt}`, state: isApiError(failure, 'not_found') ? 'notFound' : 'failed' }),
    )
    return () => {
      live = false
    }
  }, [noteId, attempt, operatorFetch, handleMaintenance])

  const heading = creating ? '새 노트' : '노트 수정'
  return (
    <main>
      <Link to={operatorPaths.home} className={styles.link}>
        노트 목록으로
      </Link>
      <h1 className={styles.title}>{heading}</h1>
      {!current ? (
        <StateMessage kind="loading" title="노트를 불러오는 중이에요" />
      ) : 'state' in current ? (
        current.state === 'notFound' ? (
          <StateMessage kind="empty" title="찾을 수 없는 노트예요" description="이미 삭제됐을 수 있어요. 목록에서 다시 골라 주세요." />
        ) : (
          <StateMessage
            kind="error"
            title="노트를 불러오지 못했어요"
            description="잠시 뒤에 다시 시도해 주세요."
            action={<Button onClick={() => setAttempt((count) => count + 1)}>다시 시도</Button>}
          />
        )
      ) : (
        // 다시 불러오면 서버의 최신 노트로 폼을 새로 그린다(입력이 사라진다).
        <NoteForm key={`${current.note?.id ?? 'new'}:${current.note?.revision ?? 0}`} note={current.note} onReload={() => setAttempt((count) => count + 1)} />
      )}
    </main>
  )
}

type NoteFormProps = { note: OperatorNote | null; onReload: () => void }

type Fields = { title: string; studiedOn: string; body: string }

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
const timeOf = (date: Date) => date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })
const whenOf = (iso: string) => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' })} ${timeOf(date)}`
}
const sameFields = (a: Fields, b: Fields) => a.title === b.title && a.studiedOn === b.studiedOn && a.body === b.body

// 초안을 보관하기 전에 기다리는 시간(입력이 멈춘 뒤)
const DRAFT_DELAY_MS = 1000

function NoteForm({ note, onReload }: NoteFormProps) {
  const navigate = useNavigate()
  const operatorFetch = useOperatorApi()
  const creating = note === null
  const noteId = note?.id ?? null
  const formRef = useRef<HTMLFormElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const dateRef = useRef<HTMLInputElement>(null)
  const view = useEditorMode()
  const previewing = view.mode === 'preview'
  // 서버에 저장된 값. 이 값과 다르면 「저장 안 됨」이다.
  // 새 노트는 작성일만 화면을 연 날(한국 시간)로 채우고 시작한다(MEG-399). 날짜가 비어 있던 노트는 채우지 않는다.
  const [saved] = useState<Fields>(() =>
    note ? { title: note.title, studiedOn: note.studiedOn, body: note.body } : { title: '', studiedOn: todayInKorea(), body: '' },
  )
  const [title, setTitle] = useState(saved.title)
  const [studiedOn, setStudiedOn] = useState(saved.studiedOn)
  const [body, setBody] = useState(saved.body)
  // 열 때 찾은 초안. 서버 내용과 같으면 묻지 않는다. 고르기 전에는 새로 보관하지 않는다(찾은 초안을 덮지 않게).
  const [offer, setOffer] = useState<NoteDraft | null>(() => {
    const draft = readDraft(noteId)
    return draft && !sameFields(draft, saved) ? draft : null
  })
  const [keptAt, setKeptAt] = useState<Date | null>(null)
  // 이 편집이 기준으로 삼는 서버 revision. 초안을 이어 쓰면 초안을 만든 때의 revision이 된다.
  // 그래야 그사이 서버가 바뀌었을 때 저장하면 409 충돌 안내가 나온다(다른 사람의 변경을 조용히 덮지 않게).
  const [baseRevision, setBaseRevision] = useState<number | null>(note?.revision ?? null)
  // 저장·삭제·다시 불러오기로 이 화면을 끝냈다. 이후에는 초안을 다시 만들지 않는다.
  const doneRef = useRef(false)
  // 화면을 떠날 때 마지막 입력을 바로 보관하려고 최신 값을 둔다(1초 기다리는 사이에 떠나도 잃지 않게).
  const latest = useRef({ title: saved.title, studiedOn: saved.studiedOn, body: saved.body, dirty: false, offer: false, baseRevision: note?.revision ?? null })
  const [error, setError] = useState('')
  const [dateError, setDateError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleteError, setDeleteError] = useState('')

  const dirty = !sameFields({ title, studiedOn, body }, saved)
  const serverChanged = offer !== null && !creating && offer.revision !== note.revision
  const offerOpen = offer !== null

  useEffect(() => {
    latest.current = { title, studiedOn, body, dirty, offer: offer !== null, baseRevision }
  })

  // 지금 값을 초안으로 바로 보관한다. 끝낸 화면이거나, 바뀐 게 없거나, 찾은 초안을 아직 고르지 않았으면 하지 않는다.
  function keepNow() {
    const now = latest.current
    if (doneRef.current || now.offer || sameFields(now, saved)) return false
    return writeDraft(noteId, { title: now.title, studiedOn: now.studiedOn, body: now.body, revision: now.baseRevision, savedAt: new Date().toISOString() })
  }

  // 입력이 멈추고 1초 지나면 이 브라우저에 초안을 보관한다. 서버에는 보내지 않는다.
  // 저장된 값으로 되돌아가면 초안을 지운다.
  useEffect(() => {
    if (offer) return
    if (!dirty) {
      removeDraft(noteId)
      return
    }
    const timer = window.setTimeout(() => {
      if (keepNow()) setKeptAt(new Date())
    }, DRAFT_DELAY_MS)
    return () => window.clearTimeout(timer)
    // keepNow는 latest(ref)만 읽는다. 값이 바뀔 때마다 1초를 다시 센다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, studiedOn, body, dirty, offer, noteId])

  // 1초를 기다리는 사이에 화면을 떠나도(취소·목록 링크·로그아웃·새로고침·창 닫기) 마지막 입력을 바로 보관한다.
  useEffect(() => {
    allowDrafts()
    const onHide = () => {
      keepNow()
    }
    window.addEventListener('pagehide', onHide)
    // 로그아웃 확인 전에 기다리던 입력을 바로 보관한다(1초 안에 로그아웃해도 확인 창 목록에 들어가게).
    const unregister = registerDraftFlush(() => {
      if (keepNow()) setKeptAt(new Date())
    })
    return () => {
      window.removeEventListener('pagehide', onHide)
      unregister()
      keepNow()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 저장하지 않은 변경이 있으면 창을 닫거나 새로고침할 때 브라우저 기본 확인을 띄운다.
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  // Ctrl/Cmd+S로 저장한다. 브라우저의 페이지 저장 창은 막는다. 키 위치(code)로 판정한다(한글 입력 상태에서도 같게).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyS' || event.altKey || event.shiftKey || !(IS_MAC ? event.metaKey : event.ctrlKey)) return
      event.preventDefault()
      // 한글을 조합하는 중이면 마지막 글자가 아직 본문에 들어가지 않았을 수 있어 저장하지 않는다.
      if (event.isComposing) return
      // 삭제 확인 창이나 초안 되살리기 창이 열려 있으면 저장하지 않는다(고르기 전에 서버 내용을 다시 저장하지 않게).
      if (!confirmingDelete && !offerOpen && !document.querySelector('dialog[open]')) formRef.current?.requestSubmit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirmingDelete, offerOpen])

  // 초안 창에서 고르고 나면 포커스를 제목 칸으로 옮긴다(창이 닫히며 포커스를 옮긴 뒤라 효과에서 한다).
  const hadOffer = useRef(offer !== null)
  useEffect(() => {
    if (offer === null && hadOffer.current) {
      hadOffer.current = false
      titleRef.current?.focus()
    }
  }, [offer])

  function resumeDraft() {
    if (!offer) return
    setTitle(offer.title)
    setStudiedOn(offer.studiedOn)
    setBody(offer.body)
    setKeptAt(new Date(offer.savedAt))
    setBaseRevision(offer.revision)
    setOffer(null)
  }

  function discardDraft() {
    removeDraft(noteId)
    setOffer(null)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    if (!title.trim() || !studiedOn.trim() || !body.trim()) {
      setError(MESSAGES.required)
      // 미리보기에서 저장했으면 편집으로 돌아가, 비어 있는 첫 칸에 포커스를 둔다(MEG-432 R8).
      view.toEdit(() => {
        if (title.trim() && studiedOn.trim()) {
          view.editor.current?.focus()
          return
        }
        const field = title.trim() ? dateRef.current : titleRef.current
        field?.focus({ preventScroll: true })
        field?.scrollIntoView({ block: 'center' })
      })
      return
    }
    // Ctrl+S는 칸을 벗어나지 않고 저장하므로 여기서도 날짜를 고치고 검사한다.
    const date = checkDate(studiedOn)
    setDateError(date.error)
    if (date.error) {
      setError('')
      // 오류 줄까지 그린 뒤 칸을 보인다. 위쪽 저장 막대에 가리지 않는 여백은 CSS(scroll-margin)가 준다.
      view.toEdit(() => {
        dateRef.current?.focus({ preventScroll: true })
        requestAnimationFrame(() => dateRef.current?.scrollIntoView({ block: 'nearest' }))
      })
      return
    }
    setStudiedOn(date.value)
    setBusy(true)
    setError('')
    setConflict(false)
    try {
      await saveNote(operatorFetch, noteId, { title: title.trim(), studiedOn: date.value, body }, baseRevision)
      doneRef.current = true
      // 찾은 초안을 아직 고르지 않고 저장했으면(Ctrl+S 등) 그 초안은 남겨 둔다. 사람이 고르지 않은 초안을 지우지 않는다.
      if (!offer) removeDraft(noteId)
      navigate(operatorPaths.home, { state: { notice: MESSAGES.saved } })
    } catch (failure) {
      if (isApiError(failure, 'conflict', 'stale_revision')) {
        // 다른 곳에서 바뀌었다. 입력은 지우지 않고 안내만 한다.
        setConflict(true)
      } else {
        // 권한 상실이면 operatorFetch가 로그인 상태를 다시 읽어 경로 보호가 화면을 내보낸다. 서버에 쓰기 API가 없을 때(404)도 여기로 온다.
        setError(MESSAGES.saveFailed)
      }
      setBusy(false)
    }
  }

  async function handleDelete() {
    if (!note || busy) return
    setBusy(true)
    setDeleteError('')
    try {
      await deleteNote(operatorFetch, note.id)
      doneRef.current = true
      removeDraft(noteId)
      navigate(operatorPaths.home, { state: { notice: MESSAGES.deleted } })
    } catch {
      setDeleteError(MESSAGES.deleteFailed)
      setBusy(false)
    }
  }

  // 상태 문구는 바뀔 때만 화면 낭독기가 읽는다(같은 문구로 다시 그려도 새로 알리지 않는다).
  const status = busy ? (
    MESSAGES.statusSaving
  ) : dirty ? (
    <>
      <strong>{MESSAGES.statusDirty}</strong>
      {keptAt ? ` · ${MESSAGES.statusKept(timeOf(keptAt))}` : ''}
    </>
  ) : (
    MESSAGES.statusClean
  )

  return (
    // 미리보기에서는 숨은 칸에 브라우저의 필수 입력 안내를 띄울 수 없어, handleSubmit의 검사만 쓴다.
    <form ref={formRef} className={styles.formCard} noValidate={previewing} onSubmit={handleSubmit}>
      <div ref={view.bar} role="region" aria-label={MESSAGES.saveBar} className={styles.saveBar}>
        <p role="status" className={styles.saveStatus}>
          <span className={styles.saveDot} aria-hidden="true" />
          <span>{status}</span>
        </p>
        <div className={styles.saveActions}>
          <ViewSwitch mode={view.mode} request={view.request} />
          <div className={styles.row}>
            <Button
              type="submit"
              variant="primary"
              aria-disabled={busy ? 'true' : undefined}
              title={IS_MAC ? MESSAGES.saveShortcut.replace('Ctrl', 'Cmd') : MESSAGES.saveShortcut}
              aria-keyshortcuts={IS_MAC ? 'Meta+S' : 'Control+S'}
            >
              {busy ? MESSAGES.saving : MESSAGES.save}
            </Button>
            <Link to={operatorPaths.home} className={styles.cancel}>
              {MESSAGES.cancel}
            </Link>
          </div>
        </div>
        {!creating ? <p className={styles.saveNote}>{MESSAGES.noticeEdit}</p> : null}
      </div>
      {conflict ? (
        <div role="alert" className={styles.conflict}>
          <p>{MESSAGES.conflict}</p>
          <Button
            onClick={() => {
              // 최신 내용으로 바꾸는 선택이므로 이 노트의 초안도 지운다(되살리기 안내가 다시 뜨지 않게, 2026-12-02 결정).
              doneRef.current = true
              removeDraft(noteId)
              onReload()
            }}
          >
            {MESSAGES.reload}
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className={styles.error}>
          오류: {error}
        </p>
      ) : null}
      {offer ? (
        <NoteDraftDialog
          title={MESSAGES.draftTitle}
          when={creating ? MESSAGES.draftWhenNew(whenOf(offer.savedAt)) : MESSAGES.draftWhen(whenOf(offer.savedAt))}
          changed={serverChanged ? MESSAGES.draftChanged : null}
          resumeLabel={MESSAGES.draftResume}
          discardLabel={MESSAGES.draftDiscard}
          onResume={resumeDraft}
          onDiscard={discardDraft}
        />
      ) : null}
      <div className={styles.fields} hidden={previewing}>
        <TextField
          label="제목"
          ref={titleRef}
          required
          maxLength={TITLE_MAX}
          value={title}
          onChange={(event) => {
            latest.current = { ...latest.current, title: event.target.value }
            setTitle(event.target.value)
          }}
        />
        <DateField
          label="작성일"
          required
          inputRef={dateRef}
          value={studiedOn}
          error={dateError}
          onErrorChange={setDateError}
          onChange={(next) => {
            latest.current = { ...latest.current, studiedOn: next }
            setStudiedOn(next)
          }}
        />
      </div>
      <MarkdownEditor
        control={view}
        previewHead={
          <>
            {title.trim() ? <h2 className={styles.previewTitle}>{title}</h2> : null}
            {studiedOn.trim() ? <p className={styles.previewDate}>{studiedOn}</p> : null}
          </>
        }
        label="본문"
        required
        maxLength={BODY_MAX}
        previewMode="note"
        images={note?.images}
        hint={MESSAGES.imageHint}
        value={body}
        onChange={(next) => {
          // 편집기가 보낸 값은 렌더를 기다리지 않고 바로 latest에 넣는다(위 제목 칸과 같은 이유).
          latest.current = { ...latest.current, body: next }
          setBody(next)
        }}
      />
      {!creating && !previewing ? (
        <div className={styles.divider}>
          <Button onClick={() => setConfirmingDelete(true)}>노트 삭제</Button>
        </div>
      ) : null}
      {confirmingDelete && note ? (
        <NoteDeleteDialog
          title={note.title}
          busy={busy}
          error={deleteError}
          onConfirm={() => void handleDelete()}
          onClose={() => {
            setConfirmingDelete(false)
            setDeleteError('')
          }}
        />
      ) : null}
    </form>
  )
}
