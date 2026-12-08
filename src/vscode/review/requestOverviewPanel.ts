import * as vscode from 'vscode'
import type { CommandEnv } from '../../app/commands/context'
import { overviewMarkdown } from '../../app/review/requestOverview'
import { errorMessage } from '../../util/logger'

export interface RequestRef {
  root: string
  number: number
  title: string
}

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size);
  color: var(--vscode-foreground); line-height: 1.5; padding: 0 20px 20px; max-width: 900px; }
a { color: var(--vscode-textLink-foreground); }
code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background);
  padding: 1px 4px; border-radius: 3px; }
pre { background: var(--vscode-textCodeBlock-background); padding: 8px; overflow-x: auto; }
pre code { padding: 0; background: none; }
table { border-collapse: collapse; }
td, th { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; }
img { max-width: 100%; }
hr { border: 0; border-top: 1px solid var(--vscode-panel-border); }
blockquote { margin: 0; padding-left: 12px; border-left: 3px solid var(--vscode-textBlockQuote-border); }
`

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

// Images may come from anywhere on the web, as on the forge's page. Nothing else loads, no script
// runs and no form posts; the webview leaves out command links.
function page(body: string): string {
  const csp =
    "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; form-action 'none'"
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${STYLE}</style></head><body>${body}</body></html>`
}

async function render(markdown: string): Promise<string> {
  try {
    const html = await vscode.commands.executeCommand<string>('markdown.api.render', markdown)
    if (typeof html === 'string') {
      return html
    }
  } catch {
    // The built-in Markdown extension is turned off: the text shows as it is.
  }
  return `<pre>${escapeHtml(markdown)}</pre>`
}

// A request's state, people and description, in a webview of its own per request.
export class RequestOverviewPanels implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>()

  constructor(private readonly env: () => CommandEnv) {}

  async open(ref: RequestRef): Promise<void> {
    const key = `${ref.root}#${ref.number}`
    let panel = this.panels.get(key)
    if (panel) {
      panel.reveal()
    } else {
      panel = vscode.window.createWebviewPanel(
        'ukemi.requestOverview',
        `#${ref.number} ${ref.title}`,
        vscode.ViewColumn.Active,
        { enableScripts: false, enableCommandUris: false, localResourceRoots: [] },
      )
      this.panels.set(key, panel)
      const opened = panel
      opened.onDidDispose(() => {
        if (this.panels.get(key) === opened) {
          this.panels.delete(key)
        }
      })
    }
    panel.webview.html = page('<p>Loading…</p>')
    panel.webview.html = page(await render(await this.markdown(ref)))
  }

  private async markdown(ref: RequestRef): Promise<string> {
    const env = this.env()
    const model = env.registry.modelFor(ref.root)
    if (!model) {
      return '_The repository of this request is no longer open._'
    }
    try {
      const [target, client] = await Promise.all([
        env.forge.target(model),
        env.forge.client(model, true),
      ])
      if (!target || !client?.requestOverview) {
        return '_Sign in to the forge to see this request._'
      }
      return overviewMarkdown(await client.requestOverview(ref.number), target.kind)
    } catch (error: unknown) {
      return `Could not load #${ref.number}: ${errorMessage(error)}`
    }
  }

  dispose(): void {
    this.panels.forEach((panel) => panel.dispose())
    this.panels.clear()
  }
}
