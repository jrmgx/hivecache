import { useEffect, useRef, useState } from 'react';

interface ArchiveViewerProps {
  contentUrl: string | null | undefined;
}

// Links of the archive open in a new tab, out of the sandbox: the policy travels with the document
const ARCHIVE_POLICY = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;

// Never add allow-scripts: archives come from anyone and share the origin of the client (and so its JWT)
const ARCHIVE_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox';

const withArchivePolicy = (html: string): string => {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
  return doctype + ARCHIVE_POLICY + html.slice(doctype.length);
};

const fetchArchive = async (contentUrl: string): Promise<string> => {
  const response = await fetch(contentUrl);
  if (!response.ok || !response.body) {
    throw new Error('Failed to fetch archive');
  }
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text();
};

export const ArchiveViewer = ({ contentUrl }: ArchiveViewerProps) => {
  const [archiveUrl, setArchiveUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    let isCurrent = true;
    let blobUrl: string | null = null;

    const loadArchive = async () => {
      setArchiveUrl(null);
      if (!contentUrl) {
        setIsLoading(false);
        return;
      }

      setIsLoading(true);
      try {
        const html = await fetchArchive(contentUrl);
        if (!isCurrent) return;
        blobUrl = URL.createObjectURL(new Blob([withArchivePolicy(html)], { type: 'text/html;charset=utf-8' }));
        setArchiveUrl(blobUrl);
      } catch (err) {
        console.error('Failed to load archive:', err);
      } finally {
        if (isCurrent) setIsLoading(false);
      }
    };

    loadArchive();

    return () => {
      isCurrent = false;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [contentUrl]);

  const handleIframeLoad = () => {
    const frame = iframeRef.current;
    const scrollHeight = frame?.contentDocument?.body?.scrollHeight ?? 0;
    if (frame && scrollHeight > 0) {
      frame.style.height = `${scrollHeight + 100}px`;
    }
  };

  return (
    <div className="row my-3">
      <div className="col-12">
        {isLoading ? (
          <div className="text-center py-5">
            <div className="spinner-border" role="status">
              <span className="visually-hidden">Loading archive...</span>
            </div>
          </div>
        ) : archiveUrl ? (
          <div className="card overflow-hidden">
            <iframe
              ref={iframeRef}
              sandbox={ARCHIVE_SANDBOX}
              src={archiveUrl}
              onLoad={handleIframeLoad}
              style={{
                width: '100%',
                minHeight: '600px',
                border: 'none',
                display: 'block',
              }}
              title="Archived Content"
            />
          </div>
        ) : (
          <div className="alert alert-warning" role="alert">
            Failed to load archived content.
          </div>
        )}
      </div>
    </div>
  );
};
