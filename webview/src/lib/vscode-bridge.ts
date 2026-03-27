/**
 * vscode-bridge.ts — Type-safe communication between WebView and Extension Host.
 *
 * Uses the VSCode WebView postMessage API.
 * Extension → WebView: window.addEventListener('message')
 * WebView → Extension: vscodeApi.postMessage()
 */

// Acquire VSCode API (available in WebView context, injected by VSCode)
interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

let vscodeApi: VsCodeApi | null = null;

function getApi(): VsCodeApi | null {
  if (vscodeApi) return vscodeApi;
  try {
    vscodeApi = acquireVsCodeApi();
    return vscodeApi;
  } catch {
    // Not running inside VSCode WebView (e.g., dev server)
    return null;
  }
}

/**
 * Send a message from WebView to Extension Host.
 */
export function postToExtension(message: { type: string; [key: string]: unknown }): void {
  const api = getApi();
  if (api) {
    api.postMessage(message);
  } else {
    console.warn('[vscode-bridge] Not in WebView context, message dropped:', message.type);
  }
}

/**
 * Request the extension to open a file in the editor.
 */
export function openFile(filePath: string): void {
  postToExtension({ type: 'open-file', filePath });
}

/**
 * Register a listener for messages from Extension Host.
 * Returns an unsubscribe function.
 */
export function onExtensionMessage(handler: (message: { type: string; data?: unknown }) => void): () => void {
  const listener = (event: MessageEvent) => {
    const msg = event.data;
    if (msg && typeof msg.type === 'string') {
      handler(msg);
    }
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}

/**
 * Notify the extension that the WebView is ready to receive data.
 */
export function notifyReady(): void {
  postToExtension({ type: 'ready' });
}
