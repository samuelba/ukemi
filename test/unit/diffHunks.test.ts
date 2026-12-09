import { describe, expect, test } from 'vitest'
import { commentingLines, diffRange, parseGitDiff } from '../../src/app/review/diffHunks'

const DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,4 +1,5 @@',
  ' one',
  '-two',
  '+TWO',
  '+extra',
  ' three',
  ' four',
  '@@ -20,2 +21,2 @@ function tail() {',
  ' keep',
  '-old',
  '\\ No newline at end of file',
  '+new',
  'diff --git a/old name.txt b/new name.txt',
  'similarity index 90%',
  'rename from old name.txt',
  'rename to new name.txt',
  '--- a/old name.txt',
  '+++ b/new name.txt',
  '@@ -3 +3 @@',
  '-a',
  '+b',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-x',
  '-y',
  'diff --git a/image.png b/image.png',
  'Binary files a/image.png and b/image.png differ',
  '',
].join('\n')

describe('parseGitDiff', () => {
  const files = parseGitDiff(DIFF)

  test('reads the lines of each hunk with their old and new numbers', () => {
    const app = files.get('src/app.ts')
    expect(app?.oldPath).toBe('src/app.ts')
    expect(app?.hunks).toHaveLength(2)
    expect(app?.hunks[0]).toEqual([
      { oldLine: 1, newLine: 1, oldIndex: 1, newIndex: 1 },
      { oldLine: 2, newLine: null, oldIndex: 2, newIndex: 2 },
      { oldLine: null, newLine: 2, oldIndex: 3, newIndex: 2 },
      { oldLine: null, newLine: 3, oldIndex: 3, newIndex: 3 },
      { oldLine: 3, newLine: 4, oldIndex: 3, newIndex: 4 },
      { oldLine: 4, newLine: 5, oldIndex: 4, newIndex: 5 },
    ])
    expect(app?.hunks[1]).toEqual([
      { oldLine: 20, newLine: 21, oldIndex: 20, newIndex: 21 },
      { oldLine: 21, newLine: null, oldIndex: 21, newIndex: 22 },
      { oldLine: null, newLine: 22, oldIndex: 22, newIndex: 22 },
    ])
  })

  test('keys a renamed file by its new path and keeps the old one', () => {
    expect(files.get('new name.txt')).toMatchObject({
      oldPath: 'old name.txt',
      hunks: [
        [
          { oldLine: 3, newLine: null },
          { oldLine: null, newLine: 3 },
        ],
      ],
    })
  })

  test('keys a deleted file by its old path, and keeps a binary file without hunks', () => {
    expect(files.get('gone.txt')?.hunks[0]).toHaveLength(2)
    expect(files.get('image.png')).toMatchObject({ oldPath: 'image.png', hunks: [] })
  })

  test('fingerprints the diff of each file, whatever its line numbers', () => {
    const moved = parseGitDiff(DIFF.replace('@@ -20,2 +21,2 @@', '@@ -40,2 +41,2 @@'))
    const edited = parseGitDiff(DIFF.replace('+new', '+newer'))
    const binary = parseGitDiff(DIFF.replace('Binary files', 'index 1..2 100644\nBinary files'))
    const fingerprints = (parsed: typeof files) =>
      Object.fromEntries([...parsed].map(([path, file]) => [path, file.fingerprint]))

    expect(fingerprints(moved)).toEqual(fingerprints(files))
    expect(edited.get('src/app.ts')?.fingerprint).not.toBe(files.get('src/app.ts')?.fingerprint)
    expect(edited.get('gone.txt')?.fingerprint).toBe(files.get('gone.txt')?.fingerprint)
    expect(binary.get('image.png')?.fingerprint).not.toBe(files.get('image.png')?.fingerprint)
    expect(new Set(Object.values(fingerprints(files))).size).toBe(files.size)
  })

  test('takes the paths of a file without hunks from its diff line', () => {
    const parsed = parseGitDiff(
      [
        'diff --git a/a b/c b/a b/c',
        'old mode 100644',
        'new mode 100755',
        'diff --git "a/x\\ty" "b/x\\ty"',
        'Binary files differ',
        'diff --git a/old b/new',
        'similarity index 100%',
        'rename from old',
        'rename to new',
      ].join('\n'),
    )

    expect([...parsed].map(([path, file]) => [path, file.oldPath])).toEqual([
      ['a b/c', 'a b/c'],
      ['x\ty', 'x\ty'],
      ['new', 'old'],
    ])
  })

  test('reads quoted paths', () => {
    const quoted = parseGitDiff(
      [
        'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
        '--- "a/caf\\303\\251.txt"',
        '+++ "b/caf\\303\\251.txt"',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n'),
    )
    expect([...quoted.keys()]).toEqual(['café.txt'])
    const emoji = parseGitDiff(
      [
        'diff --git "a/🙂 \\t.txt" "b/🙂 \\t.txt"',
        '+++ "b/🙂 \\t.txt"',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n'),
    )
    expect([...emoji.keys()]).toEqual(['🙂 \t.txt'])
  })
})

describe('commentingLines', () => {
  const app = parseGitDiff(DIFF).get('src/app.ts')

  test('gives the line span of each hunk on a side, 1-based', () => {
    expect(commentingLines(app, 'right')).toEqual([
      [1, 5],
      [21, 22],
    ])
    expect(commentingLines(app, 'left')).toEqual([
      [1, 4],
      [20, 21],
    ])
    expect(commentingLines(undefined, 'right')).toEqual([])
  })
})

describe('diffRange', () => {
  const app = parseGitDiff(DIFF).get('src/app.ts')

  test('finds the first and last diff line of a span within one hunk', () => {
    expect(diffRange(app, 'right', 2, 4)).toEqual({
      start: { oldLine: null, newLine: 2, oldIndex: 3, newIndex: 2 },
      end: { oldLine: 3, newLine: 4, oldIndex: 3, newIndex: 4 },
    })
    expect(diffRange(app, 'left', 2, 2)?.start).toMatchObject({ oldLine: 2, newLine: null })
  })

  test('refuses a span outside the diff or across hunks', () => {
    expect(diffRange(app, 'right', 6, 6)).toBeNull()
    expect(diffRange(app, 'right', 5, 21)).toBeNull()
    expect(diffRange(undefined, 'right', 1, 1)).toBeNull()
  })
})

describe('a truncated hunk', () => {
  test('keeps the file after it', () => {
    const files = parseGitDiff(
      [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,5 +1,5 @@',
        ' one',
        '-two',
        '+TWO',
        'diff --git a/b.ts b/b.ts',
        '--- a/b.ts',
        '+++ b/b.ts',
        '@@ -1 +1 @@',
        '-x',
        '+y',
      ].join('\n'),
    )

    expect([...files.keys()]).toEqual(['a.ts', 'b.ts'])
    expect(files.get('b.ts')?.hunks).toHaveLength(1)
  })
})
