import { type Issue, type Rule, RULE_TITLES, SEVERITIES } from '../core/checks/issue.ts'

const ORDER = Object.keys(RULE_TITLES) as Rule[]

/** The problems, one group for each rule: a project easily has a hundred overlapping texts. */
export function ChecksPanel(props: {
  issues: Issue[] | undefined
  current: Issue | undefined
  sheetNames: string[]
  onShow(issue: Issue): void
}) {
  const { issues, current, sheetNames, onShow } = props
  if (!issues) return <li className="empty">Checking the schematic…</li>
  if (!issues.length) return <li className="empty">No problems found.</li>
  const groups = SEVERITIES.flatMap((severity) => {
    const rules = new Map<Rule, Issue[]>()
    for (const issue of issues) {
      if (issue.severity === severity) rules.set(issue.rule, [...(rules.get(issue.rule) ?? []), issue])
    }
    // The titles are in order of importance.
    return ORDER.flatMap((rule) => (rules.has(rule) ? [{ severity, rule, found: rules.get(rule)! }] : []))
  })
  return groups.map(({ severity, rule, found }) => (
    <li key={severity + rule} className="check-group">
      <details open={severity !== 'info'}>
        <summary>
          <span className={`severity ${severity}`} role="img" aria-label={severity} title={severity} />
          <span>{RULE_TITLES[rule]}</span>
          <small>{found.length}</small>
        </summary>
        {found.map((issue, i) => (
          <button
            type="button"
            className="row issue"
            // biome-ignore lint/suspicious/noArrayIndexKey: the list is only ever replaced as a whole
            key={i}
            aria-current={issue === current}
            onClick={() => onShow(issue)}
          >
            {issue.sheet !== undefined && <small>{sheetNames[issue.sheet]}</small>}
            <span>{issue.message}</span>
            {issue === current && issue.fix && <span className="fix">{issue.fix}</span>}
          </button>
        ))}
      </details>
    </li>
  ))
}
