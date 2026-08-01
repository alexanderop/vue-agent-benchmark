/** Terminal output helpers: colour, tables, and consistent status labels. */

// Written as an escape sequence so no raw control byte lives in the source.
const ESC = ''
const useColor = process.stdout.isTTY && !process.env.NO_COLOR

const wrap = (code: string) => (text: string) =>
  useColor ? `${ESC}[${code}m${text}${ESC}[0m` : text

/** Matches SGR colour codes so column widths measure visible characters. */
const ANSI = new RegExp(`${ESC}\\[\\d+m`, 'g')

const visibleLength = (text: string): number => text.replaceAll(ANSI, '').length

export const style = {
  bold: wrap('1'),
  dim: wrap('2'),
  red: wrap('31'),
  green: wrap('32'),
  yellow: wrap('33'),
  blue: wrap('34'),
  cyan: wrap('36'),
}

export function info(message: string): void {
  console.log(message)
}

export function step(message: string): void {
  console.log(`${style.cyan('›')} ${message}`)
}

export function success(message: string): void {
  console.log(`${style.green('✓')} ${message}`)
}

export function warn(message: string): void {
  console.log(`${style.yellow('!')} ${message}`)
}

export function failure(message: string): void {
  console.log(`${style.red('✗')} ${message}`)
}

export function detail(message: string): void {
  console.log(style.dim(`  ${message}`))
}

export function statusLabel(status: string): string {
  switch (status) {
    case 'passed':
      return style.green('passed')
    case 'failed':
      return style.red('failed')
    case 'infrastructure_failure':
      return style.yellow('infrastructure failure')
    case 'skipped':
      return style.dim('skipped')
    case 'errored':
      return style.yellow('errored')
    default:
      return status
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${Math.round(seconds % 60)}s`
}

export function formatPercent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`
}

/** Renders a simple aligned table, ignoring colour codes when measuring. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(
      header.length,
      ...rows.map((row) => visibleLength(row[column] ?? '')),
    ),
  )
  const line = (cells: string[]) =>
    cells
      .map(
        (cell, column) =>
          cell +
          ' '.repeat(Math.max(0, (widths[column] ?? 0) - visibleLength(cell))),
      )
      .join('  ')
      .trimEnd()

  return [
    style.bold(line(headers)),
    style.dim(line(widths.map((width) => '─'.repeat(width)))),
    ...rows.map(line),
  ].join('\n')
}
