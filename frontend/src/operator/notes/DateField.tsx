// 날짜 입력 칸과 달력(MEG-397, 캔버스 F5-1d-date-*). 칸에 직접 치거나 달력에서 고른다.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, Ref, RefObject } from 'react'
import { cx } from '../../components/cx.ts'
import fieldStyles from '../../components/TextField.module.css'
import { addDays, addMonths, checkDate, parseDate, partsOf, todayInKorea, weekdayOf, weeksOf } from './dates.ts'
import styles from './DateField.module.css'

const MESSAGES = {
  hint: '예: 2027-01-01. 숫자만 쳐도 돼요.',
  open: '달력에서 고르기',
  prevMonth: '이전 달',
  nextMonth: '다음 달',
  pickToday: '오늘로 고르기',
  close: '닫기',
} as const
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']

// Enter를 길게 누르면 처음 한 번만 받는다. 열자마자 고르거나, 고르고 닫은 뒤 다시 열리지 않게 한다.
function ignoreHeldEnter(event: KeyboardEvent) {
  if (event.key === 'Enter' && event.repeat) event.preventDefault()
}

type DateFieldProps = {
  label: string
  value: string
  error: string
  required?: boolean
  inputRef?: Ref<HTMLInputElement>
  onChange: (value: string) => void
  onErrorChange: (error: string) => void
}

export function DateField({ label, value, error, required, inputRef, onChange, onErrorChange }: DateFieldProps) {
  const id = useId()
  const hintId = `${id}-hint`
  const errorId = `${id}-error`
  const fieldRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)

  // 칸 밖을 누르는 중에 오류 줄이 생기면 아래 내용이 밀려 그 클릭이 빗나간다. 누르는 동안에는 기다렸다가 손을 뗀 뒤 알린다.
  const pressing = useRef(false)
  useEffect(() => {
    const down = () => {
      pressing.current = true
    }
    const up = () => {
      pressing.current = false
    }
    // 터치는 손을 뗀 뒤에 mousedown·blur·click이 이어서 오므로 pointer가 아니라 mouse 이벤트로 본다.
    // 우클릭 메뉴처럼 mouseup이 오지 않는 경우에는 다음 키 입력에서 되돌린다.
    window.addEventListener('mousedown', down, true)
    window.addEventListener('mouseup', up, true)
    window.addEventListener('keydown', up, true)
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('mouseup', up, true)
      window.removeEventListener('keydown', up, true)
    }
  }, [])
  // 손을 떼기 전에 값이 바뀌었으면 옛 오류를 띄우지 않으려고 최신 값을 본다.
  const latestValue = useRef(value)
  useEffect(() => {
    latestValue.current = value
  })
  function report(message: string) {
    if (!message || !pressing.current) {
      onErrorChange(message)
      return
    }
    // click이 먼저 처리되게 한 박자 늦춘다.
    window.addEventListener('mouseup', () => window.setTimeout(() => onErrorChange(checkDate(latestValue.current).error)), { once: true })
  }

  return (
    <div>
      <label htmlFor={id} className={fieldStyles.label}>
        {label}
      </label>
      <div ref={fieldRef} className={styles.field}>
        <input
          ref={inputRef}
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          required={required}
          className={cx(fieldStyles.control, styles.input)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          value={value}
          onChange={(event) => {
            onChange(event.target.value)
            onErrorChange('')
          }}
          onBlur={() => {
            const checked = checkDate(value)
            if (checked.value !== value) onChange(checked.value)
            report(checked.error)
          }}
        />
        <button ref={buttonRef} type="button" className={styles.open} aria-label={MESSAGES.open} aria-haspopup="dialog" aria-expanded={open} onKeyDown={ignoreHeldEnter} onClick={() => setOpen(true)}>
          <Icon path="M4 10h16M8 3v4M16 3v4" frame />
        </button>
      </div>
      <p id={hintId} className={fieldStyles.hint}>
        {MESSAGES.hint}
      </p>
      {error ? (
        <p id={errorId} role="alert" className={fieldStyles.error}>
          오류: {error}
        </p>
      ) : null}
      {open ? (
        <Calendar
          label={`${label} 고르기`}
          value={value}
          anchor={fieldRef}
          onPick={(next) => {
            onChange(next)
            onErrorChange('')
          }}
          onClose={() => {
            setOpen(false)
            buttonRef.current?.focus()
          }}
        />
      ) : null}
    </div>
  )
}

type CalendarProps = {
  label: string
  value: string
  anchor: RefObject<HTMLDivElement | null>
  onPick: (value: string) => void
  onClose: () => void
}

// 칸 바로 아래에 여는 모달. 어디로 닫든 dialog의 close 이벤트로 모아, 뒤 화면이 다시 조작 가능해진 뒤 포커스를 돌려준다.
function Calendar({ label, value, anchor, onPick, onClose }: CalendarProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const gridRef = useRef<HTMLTableElement>(null)
  const pressedOutside = useRef(false)
  const [today, setToday] = useState(todayInKorea)
  const [selected] = useState(() => {
    const parsed = parseDate(value)
    return parsed.ok ? parsed.value : null
  })
  // 포커스가 있는(또는 Tab으로 들어올) 날짜. 보이는 달도 이 날짜가 정한다.
  const [cursor, setCursor] = useState(selected ?? today)
  const { year, month } = partsOf(cursor)
  const monthLabel = `${year}년 ${month}월`

  // 달력을 연 채 자정을 넘기면 오늘 표시를 옮긴다(MEG-399). 날짜가 그대로면 다시 그리지 않는다.
  useEffect(() => {
    const timer = window.setInterval(() => setToday(todayInKorea()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    // 칸의 가운데에 맞추고, 좁은 화면에서는 양옆 8px 안에 둔다.
    const place = () => {
      const field = anchor.current?.getBoundingClientRect()
      if (!field) return
      const view = document.documentElement.clientWidth
      const width = Math.min(334, view - 16)
      const left = Math.max(8, Math.min(field.left + (field.width - width) / 2, view - width - 8))
      dialog.style.width = `${width}px`
      dialog.style.left = `${left + window.scrollX}px`
      dialog.style.top = `${field.bottom + 4 + window.scrollY}px`
    }
    place()
    if (!dialog.open) dialog.showModal()
    dialog.scrollIntoView({ block: 'nearest' })
    // 창 크기뿐 아니라 글꼴이 늦게 로드되는 등으로 칸이 밀려도 따라간다.
    const observer = new ResizeObserver(place)
    observer.observe(document.body)
    // 폼 위쪽에 안내가 생겨도 body 크기는 그대로일 수 있다(셸의 최소 높이).
    const form = anchor.current?.closest('form')
    if (form) observer.observe(form)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [anchor])

  // 열 때와 키보드로 날짜를 옮길 때만 날짜에 포커스를 준다. 이전·다음 달 버튼을 누를 때는 버튼에 둔다.
  const moveFocus = useRef(true)
  useEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    gridRef.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus()
  }, [cursor])

  function pick(next: string) {
    onPick(next)
    dialogRef.current?.close()
  }

  function onGridKey(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const moves: Record<string, () => string> = {
      ArrowLeft: () => addDays(cursor, -1),
      ArrowRight: () => addDays(cursor, 1),
      ArrowUp: () => addDays(cursor, -7),
      ArrowDown: () => addDays(cursor, 7),
      Home: () => addDays(cursor, -weekdayOf(cursor)),
      End: () => addDays(cursor, 6 - weekdayOf(cursor)),
      PageUp: () => addMonths(cursor, event.shiftKey ? -12 : -1),
      PageDown: () => addMonths(cursor, event.shiftKey ? 12 : 1),
    }
    const next = moves[event.key]?.()
    if (!next) return
    event.preventDefault()
    if (next === cursor) return
    moveFocus.current = true
    setCursor(next)
  }

  // Tab은 달력 안에서 돈다.
  function onDialogKey(event: KeyboardEvent<HTMLDialogElement>) {
    ignoreHeldEnter(event)
    if (event.key !== 'Tab') return
    const stops = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([tabindex="-1"])')]
    const edge = event.shiftKey ? stops[0] : stops[stops.length - 1]
    if (document.activeElement !== edge) return
    event.preventDefault()
    ;(event.shiftKey ? stops[stops.length - 1] : stops[0]).focus()
  }

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-modal="true"
      aria-label={label}
      onKeyDown={onDialogKey}
      onClose={onClose}
      // 안쪽은 모두 .panel이 덮으므로 dialog 자체를 눌렀다면 바깥이다. 안에서 끌기 시작해 바깥에서 놓은 것은 닫지 않는다.
      onMouseDown={(event) => {
        pressedOutside.current = event.target === event.currentTarget
      }}
      onClick={(event) => {
        if (pressedOutside.current && event.target === event.currentTarget) event.currentTarget.close()
      }}
    >
      <div className={styles.panel}>
        <div className={styles.head}>
          <button type="button" className={styles.nav} aria-label={MESSAGES.prevMonth} onClick={() => setCursor(addMonths(cursor, -1))}>
            <Icon path="M15 5l-7 7 7 7" />
          </button>
          <h2 className={styles.month} aria-live="polite">
            {monthLabel}
          </h2>
          <button type="button" className={styles.nav} aria-label={MESSAGES.nextMonth} onClick={() => setCursor(addMonths(cursor, 1))}>
            <Icon path="M9 5l7 7-7 7" />
          </button>
        </div>
        <table ref={gridRef} role="grid" aria-label={monthLabel} className={styles.grid} onKeyDown={onGridKey}>
          <thead>
            <tr>
              {WEEKDAYS.map((name) => (
                <th key={name} scope="col" abbr={`${name}요일`}>
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeksOf(cursor).map((week, index) => (
              <tr key={index}>
                {week.map((date, weekday) =>
                  date ? (
                    <td key={date} aria-selected={date === selected}>
                      <button
                        type="button"
                        className={styles.day}
                        tabIndex={date === cursor ? 0 : -1}
                        aria-label={`${monthLabel} ${partsOf(date).day}일 ${WEEKDAYS[weekday]}요일${date === today ? ', 오늘' : ''}${date === selected ? ', 고른 날' : ''}`}
                        aria-current={date === today ? 'date' : undefined}
                        onClick={() => pick(date)}
                      >
                        {partsOf(date).day}
                      </button>
                    </td>
                  ) : (
                    <td key={weekday} />
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
        <div className={styles.foot}>
          <button type="button" className={styles.text} onClick={() => pick(todayInKorea())}>
            {MESSAGES.pickToday}
          </button>
          <button type="button" className={styles.text} onClick={() => dialogRef.current?.close()}>
            {MESSAGES.close}
          </button>
        </div>
      </div>
    </dialog>
  )
}

function Icon({ path, frame = false }: { path: string; frame?: boolean }) {
  return (
    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {frame ? <rect x="4" y="5" width="16" height="15" rx="2" /> : null}
      <path d={path} />
    </svg>
  )
}
