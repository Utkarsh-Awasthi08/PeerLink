import type { ReceivedFile } from './state';

/** Invokes a native download, not a guarantee that the user saved the file. */
export function requestBrowserDownload(file: ReceivedFile) {
  if (file.handledByStream) return;
  let url: string | undefined;
  let link: HTMLAnchorElement | undefined;
  const cleanup = () => {
    if (url) URL.revokeObjectURL(url);
    file.cleanup?.();
  };
  try {
    url = URL.createObjectURL(file.blob);
    link = document.createElement('a');
    link.href = url;
    link.download = file.filename;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    setTimeout(cleanup, 10_000);
  } catch (error) {
    cleanup();
    throw error;
  } finally { link?.remove(); }
}
