// 코드 블록 구문 강조의 지원 언어(MEG-315 기술 검토 D2). 언어를 추측하지 않고 울타리의 언어 표시만 본다.
// 이 파일은 첫 화면 묶음에 들어간다. 강조 문법은 codeHighlight.ts에 두고 필요할 때만 불러온다(D3).

// 편집기가 넣는 정보 문자열이자 강조 기준 이름이다.
export const CODE_LANGUAGE_IDS = ['bash', 'python', 'javascript', 'typescript', 'java', 'c', 'sql', 'json', 'yaml', 'http', 'dockerfile', 'html'] as const
export type CodeLanguage = (typeof CODE_LANGUAGE_IDS)[number]

const LABELS: Readonly<Record<CodeLanguage, string>> = {
  bash: 'Bash', python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript', java: 'Java', c: 'C',
  sql: 'SQL', json: 'JSON', yaml: 'YAML', http: 'HTTP', dockerfile: 'Dockerfile', html: 'HTML',
}

// 같은 언어로 읽는 다른 이름. Notion 가져오기는 이름을 소문자로 넣는다(예: shell, docker).
const ALIASES: Readonly<Record<string, CodeLanguage>> = {
  sh: 'bash', shell: 'bash', zsh: 'bash',
  py: 'python',
  js: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  h: 'c',
  yml: 'yaml',
  docker: 'dockerfile',
  xml: 'html', markup: 'html', svg: 'html',
}

const IDS: ReadonlySet<string> = new Set(CODE_LANGUAGE_IDS)

// 울타리 언어 표시를 지원 언어로 바꾼다. 없거나 지원하지 않는 언어(mermaid 포함)는 null이라 지금처럼 한 가지 색이다.
export function codeLanguage(lang: string | null | undefined): CodeLanguage | null {
  if (!lang) return null
  const name = lang.trim().toLowerCase()
  if (IDS.has(name)) return name as CodeLanguage
  return Object.hasOwn(ALIASES, name) ? ALIASES[name] : null
}

// 코드 블록 위에 보이는 언어 이름표(MEG-372). 강조 문법만 HTML과 함께 쓰는 언어는 원래 이름으로 보인다.
export function codeLanguageLabel(lang: string | null | undefined, language: CodeLanguage): string {
  const name = lang?.trim().toLowerCase()
  return name === 'xml' || name === 'svg' ? name.toUpperCase() : LABELS[language]
}
