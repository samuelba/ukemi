import { isAbsolute, relative, sep } from 'node:path'

// The path of `child` relative to `parent`, when it lies inside it and is not `parent` itself.
export function relativeInside(parent: string, child: string): string | null {
  const rel = relative(parent, child)
  const isOutside = rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  return isOutside ? null : rel
}

export function isInside(parent: string, child: string): boolean {
  return relativeInside(parent, child) !== null
}
