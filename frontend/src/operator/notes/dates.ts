// 학습일 입력(MEG-397)의 날짜 계산. 날짜는 모두 `YYYY-MM-DD` 문자열이고, 시간대에 흔들리지 않게 UTC로만 계산한다.
export type ParsedDate = { ok: true; value: string } | { ok: false; reason: 'format' | 'missing' }

const pad = (value: number, length: number) => String(value).padStart(length, '0')
const daysInMonth = (year: number, month: number) => {
  const date = new Date(0)
  date.setUTCFullYear(year, month, 0)
  return date.getUTCDate()
}
const format = (year: number, month: number, day: number) => `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`

export function partsOf(iso: string) {
  const [year, month, day] = iso.split('-').map(Number)
  return { year, month, day }
}

// 사람이 친 글자를 읽는다. `20270101`처럼 숫자만 쳐도 받는다. 빈 칸은 형식 오류로 돌려주므로 부르는 쪽이 먼저 거른다.
export function parseDate(text: string): ParsedDate {
  const match = /^(\d{4})(-?)(\d{2})\2(\d{2})$/.exec(text.trim())
  if (!match) return { ok: false, reason: 'format' }
  const [year, month, day] = [Number(match[1]), Number(match[3]), Number(match[4])]
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return { ok: false, reason: 'missing' }
  return { ok: true, value: format(year, month, day) }
}

const ERRORS = { format: '날짜를 2027-01-01처럼 써 주세요.', missing: '달력에 없는 날짜예요. 다시 확인해 주세요.' } as const

// 칸의 글자를 저장할 값으로 바꾼다. 빈 칸은 오류로 보지 않는다(필수 여부는 폼이 정한다).
export function checkDate(text: string): { value: string; error: string } {
  if (!text.trim()) return { value: '', error: '' }
  const parsed = parseDate(text)
  return parsed.ok ? { value: parsed.value, error: '' } : { value: text, error: ERRORS[parsed.reason] }
}

// 한국 시간의 오늘
export const todayInKorea = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date())

// 0(일)~6(토)
export function weekdayOf(iso: string) {
  const { year, month, day } = partsOf(iso)
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return date.getUTCDay()
}

// 1~9999년을 벗어나면 옮기지 않는다.
export function addDays(iso: string, count: number) {
  const { year, month, day } = partsOf(iso)
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day + count)
  const next = date.getUTCFullYear()
  return next < 1 || next > 9999 ? iso : format(next, date.getUTCMonth() + 1, date.getUTCDate())
}

// 옮긴 달에 그 날이 없으면 마지막 날로 맞춘다(1월 31일 → 2월 28일).
export function addMonths(iso: string, count: number) {
  const { year, month, day } = partsOf(iso)
  const index = year * 12 + (month - 1) + count
  const nextYear = Math.floor(index / 12)
  const nextMonth = (index % 12) + 1
  return nextYear < 1 || nextYear > 9999 ? iso : format(nextYear, nextMonth, Math.min(day, daysInMonth(nextYear, nextMonth)))
}

// 달력 한 달을 일요일부터 시작하는 주로 나눈다. 다른 달의 칸은 null이다.
export function weeksOf(iso: string): (string | null)[][] {
  const { year, month } = partsOf(iso)
  const cells: (string | null)[] = Array.from({ length: weekdayOf(format(year, month, 1)) }, () => null)
  for (let day = 1; day <= daysInMonth(year, month); day += 1) cells.push(format(year, month, day))
  while (cells.length % 7) cells.push(null)
  return Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7))
}
