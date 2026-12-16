import { splitScope, title } from '../shared/format'

interface SummaryProps {
  description: string
  placeholder: string
  id?: string
  tooltip?: string
}

// The first line of a description. When it does not fit, the scope gives way before the subject.
export function Summary({ description, placeholder, id, tooltip }: SummaryProps) {
  const text = title(description)
  const parts = splitScope(text)
  if (!parts) {
    return (
      <span id={id} className={`summary${text ? '' : ' muted'}`} title={tooltip}>
        {text || placeholder}
      </span>
    )
  }
  return (
    <span id={id} className="summary is-scoped" title={tooltip}>
      <span className="summary-type">{parts.before}</span>
      <span className="summary-scope">{parts.scope}</span>
      <span className="summary-subject">{parts.after}</span>
    </span>
  )
}
