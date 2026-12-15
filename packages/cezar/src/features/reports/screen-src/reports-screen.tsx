/**
 * Spike prototype B (hearsay-tools/squawk#5381): Reports screen owned and built by the reports
 * plugin, shipped as `screen.mjs` inside the plugin folder and loaded dynamically by the cockpit.
 */
import React, { useEffect, useRef, useState } from 'react';

interface ReportRow {
  id: string;
  runId: string;
  name: string;
  title: string;
  createdAt: string;
  size: number;
  taskTitle: string;
  taskStatus: string;
  groupKey: string;
  versionCount: number;
  versionIds: string[];
}

interface ReportsResponse {
  reports: ReportRow[];
  nextCursor: string | null;
  total: number;
}

interface HostBridge {
  projectId: string;
  apiBaseUrl: string;
  searchParams: URLSearchParams;
  setSearchParams: (mutate: (params: URLSearchParams) => void) => void;
  subscribeTopic: (topic: string, listener: (frame: unknown) => void) => () => void;
  liveTransport: () => string;
  onLiveTransport: (cb: () => void) => () => void;
  subscribeLiveRead: (opts: { path: string; intervalMs: number }, cb: (v: unknown, err?: unknown) => void) => () => void;
  components: {
    SplitPage: React.ComponentType<any>;
    PageShellSplitPane: React.ComponentType<any>;
    PageShellEmptyState: React.ComponentType<any>;
    PageShellSparseFooter: React.ComponentType<any>;
    HtmlReportFrame: React.ComponentType<{ html: string; title: string; className?: string }>;
    RelativeTime: React.ComponentType<{ iso: string; prefix?: string; ago?: boolean; className?: string }>;
    Button: React.ComponentType<any>;
    Input: React.ComponentType<any>;
    Pill: React.ComponentType<any>;
    Link: React.ComponentType<any>;
    useSplitCapacity: (ref: React.RefObject<HTMLDivElement | null>) => boolean;
  };
}

function displayTitle(r: ReportRow): string {
  return r.title || r.name.replace(/(.+)\.[^.]+$/, '$1');
}

export default function PluginReportsScreen({ host }: { host: HostBridge }) {
  const {
    SplitPage, PageShellSplitPane, PageShellEmptyState, PageShellSparseFooter,
    HtmlReportFrame, RelativeTime, Button, Input, Pill, Link, useSplitCapacity,
  } = host.components;

  const q = (host.searchParams.get('q') ?? '').slice(0, 1000);
  const readerId = host.searchParams.get('reader');
  const readerRunId = host.searchParams.get('run');

  const [reports, setReports] = useState<ReportRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const showPreview = useSplitCapacity(contentRef);

  // Fetch reports list (and refetch on live updates or search change)
  useEffect(() => {
    const ctrl = new AbortController();
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    const url = `${host.apiBaseUrl}/api/v1/p/${encodeURIComponent(host.projectId)}/reports${qs.toString() ? `?${qs}` : ''}`;
    fetch(url, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as ReportsResponse;
      })
      .then((data) => {
        setReports(data.reports);
        setNextCursor(data.nextCursor);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => ctrl.abort();
  }, [host.apiBaseUrl, host.projectId, q, refreshTick]);

  // Live topic subscription with in-place metadata patching (preserves ReportsFence advantage!)
  const lastStateRef = useRef<string | null>(null);
  useEffect(() => {
    const onFrame = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const frame = raw as { type?: string; epoch?: string; generation?: number; metadataGeneration?: number; runs?: Array<{ runId: string; taskTitle: string; taskStatus: string }> };
      const sig = `${frame.epoch ?? ''}:${frame.generation ?? ''}:${frame.metadataGeneration ?? ''}`;
      if (lastStateRef.current === null) {
        lastStateRef.current = sig;
        return;
      }
      if (lastStateRef.current === sig) return;
      lastStateRef.current = sig;
      if (frame.type === 'metadata' && Array.isArray(frame.runs) && q.trim() === '') {
        const map = new Map(frame.runs.map((r) => [r.runId, r]));
        setReports((prev) => prev.map((row) => {
          const patch = map.get(row.runId);
          return patch ? { ...row, taskTitle: patch.taskTitle, taskStatus: patch.taskStatus } : row;
        }));
      } else {
        setRefreshTick((t) => t + 1);
      }
    };
    const offTopic = host.subscribeTopic(`reports:project:${host.projectId}`, onFrame);
    let offRead: (() => void) | undefined;
    const syncTransport = () => {
      if (host.liveTransport() === 'finite' && !offRead) {
        offRead = host.subscribeLiveRead(
          { path: `/api/v1/p/${encodeURIComponent(host.projectId)}/reports/state`, intervalMs: 5_000 },
          (v, e) => { if (!e && v) onFrame(v); },
        );
      } else if (host.liveTransport() !== 'finite') {
        offRead?.();
        offRead = undefined;
      }
    };
    syncTransport();
    const offTransport = host.onLiveTransport(syncTransport);
    return () => { offTransport(); offRead?.(); offTopic(); };
  }, [host, q]);

  const setSearch = (value: string) => {
    host.setSearchParams((params) => {
      if (value) params.set('q', value.slice(0, 1000));
      else params.delete('q');
    });
  };

  const openReader = (report: ReportRow) => {
    host.setSearchParams((params) => {
      params.set('reader', report.id);
      params.set('run', report.runId);
    });
  };

  const closeReader = () => {
    host.setSearchParams((params) => {
      params.delete('reader');
      params.delete('run');
    });
  };

  // Full-screen reader view owned by the plugin (includes version switcher!)
  if (readerId && readerRunId) {
    const activeReport = reports.find((r) => r.runId === readerRunId && (r.id === readerId || r.versionIds.includes(readerId)));
    return (
      <PluginReportReader
        host={host}
        runId={readerRunId}
        reportId={readerId}
        report={activeReport}
        onSelectVersion={(nextId) => {
          host.setSearchParams((params) => { params.set('reader', nextId); });
        }}
        onBack={closeReader}
      />
    );
  }

  const keyOf = (r: ReportRow) => `${r.runId}\0${r.groupKey || r.id}`;
  const selected = (selectedKey ? reports.find((r) => keyOf(r) === selectedKey) : undefined) ?? reports[0] ?? null;

  const loadMore = async () => {
    if (!nextCursor) return;
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    qs.set('before', nextCursor);
    const res = await fetch(`${host.apiBaseUrl}/api/v1/p/${encodeURIComponent(host.projectId)}/reports?${qs}`);
    if (!res.ok) return;
    const data = (await res.json()) as ReportsResponse;
    setReports((prev) => [...prev, ...data.reports]);
    setNextCursor(data.nextCursor);
  };

  return (
    <SplitPage
      route="reports"
      density={loading ? 'full' : reports.length > 0 && reports.length <= 5 ? 'sparse' : 'full'}
      fillHeight
      bodyClassName="gap-4"
      header={{ title: 'Reports', subtitle: 'Published HTML snapshots from tasks in this project.' }}
    >
      <div ref={contentRef} data-slot="plugin-reports-content" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        <div className="relative w-full shrink-0">
          <Input
            maxLength={1000}
            aria-label="Search reports"
            placeholder="Search reports or source tasks…"
            value={q}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => setSearch(event.target.value)}
            className="h-10 w-full rounded-lg border-border bg-card px-3 text-sm"
          />
        </div>

        {loading ? (
          <p role="status" className="py-4 text-sm text-muted-foreground">Loading reports…</p>
        ) : error && reports.length === 0 ? (
          <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
            <p className="text-sm font-medium text-foreground">Could not load reports</p>
            <p className="text-sm text-muted-foreground">{error}</p>
            <Button variant="outline" onClick={() => setRefreshTick((t) => t + 1)}>Retry</Button>
          </div>
        ) : reports.length === 0 ? (
          <PageShellEmptyState
            title={q ? 'No matching reports' : 'No published reports yet'}
            description={q ? 'Try a different keyword or clear the search filter.' : 'Publish an HTML snapshot with hsq artifact publish to list it here.'}
            actions={q ? <Button variant="outline" onClick={() => setSearch('')}>Clear search</Button> : undefined}
          />
        ) : (
          <PageShellSplitPane
            list={
              <div data-slot="reports-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                <ul className="flex flex-col gap-1.5" aria-label="Reports">
                  {reports.map((report) => {
                    const isSelected = selected !== null && keyOf(selected) === keyOf(report);
                    const title = displayTitle(report);
                    return (
                      <li
                        key={report.id}
                        data-slot="report-row"
                        data-selected={showPreview && isSelected ? 'true' : undefined}
                        className={`flex items-start gap-3 rounded-xl border bg-card px-4 py-3 transition-colors ${showPreview && isSelected ? 'border-accent-strong/60 bg-sidebar-row-selected/40' : 'border-border'}`}
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 items-start gap-3">
                            <h2 className="flex min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground" title={title}>
                              <button
                                type="button"
                                onClick={() => openReader(report)}
                                className="min-w-0 truncate text-left text-foreground hover:underline"
                              >
                                {title}
                              </button>
                            </h2>
                            {report.versionCount > 1 ? (
                              <Pill className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">
                                {report.versionCount} versions
                              </Pill>
                            ) : null}
                            {showPreview ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`Preview ${title}`}
                                aria-pressed={isSelected}
                                onClick={() => setSelectedKey(keyOf(report))}
                              >
                                Preview
                              </Button>
                            ) : null}
                          </div>
                          <Link
                            to={`/tasks/${report.runId}`}
                            className="min-w-0 truncate text-xs text-muted-foreground no-underline hover:text-foreground hover:underline"
                          >
                            {report.taskTitle}
                          </Link>
                          <RelativeTime className="block text-xs leading-4 text-muted-foreground" iso={report.createdAt} prefix="Published " ago />
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {nextCursor ? (
                  <div className="mt-4">
                    <Button variant="outline" onClick={() => void loadMore()}>Load more reports</Button>
                  </div>
                ) : null}
                {reports.length <= 5 ? (
                  <PageShellSparseFooter summary={`${reports.length} published ${reports.length === 1 ? 'report' : 'reports'}.`} />
                ) : null}
              </div>
            }
            detail={showPreview && selected ? (
              <PluginPreviewPane host={host} report={selected} onOpenReader={() => openReader(selected)} />
            ) : null}
          />
        )}
      </div>
    </SplitPage>
  );
}

function useArtifactContent(host: HostBridge, runId: string, artifactId: string) {
  const [state, setState] = useState<{ loading: boolean; error?: string; content?: string }>({ loading: true });
  useEffect(() => {
    const ctrl = new AbortController();
    setState({ loading: true });
    fetch(`${host.apiBaseUrl}/api/v1/p/${encodeURIComponent(host.projectId)}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { type?: string; binary?: boolean; content?: string };
      })
      .then((data) => {
        if (data.type === 'file' && !data.binary && typeof data.content === 'string') {
          setState({ loading: false, content: data.content });
        } else {
          setState({ loading: false, error: 'Preview unavailable for this artifact.' });
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setState({ loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => ctrl.abort();
  }, [host.apiBaseUrl, host.projectId, runId, artifactId]);
  return state;
}

function PluginPreviewPane({ host, report, onOpenReader }: { host: HostBridge; report: ReportRow; onOpenReader: () => void }) {
  const { HtmlReportFrame, RelativeTime, Button, Pill } = host.components;
  const title = displayTitle(report);
  const doc = useArtifactContent(host, report.runId, report.id);
  const readerHref = `?reader=${encodeURIComponent(report.id)}&run=${encodeURIComponent(report.runId)}`;
  return (
    <section
      data-slot="reports-preview-pane"
      aria-label={`Preview of ${title}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
            {report.versionCount > 1 ? <Pill className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">{report.versionCount} versions</Pill> : null}
          </div>
          <p className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{report.taskTitle}</span>
            <span aria-hidden="true">·</span>
            <RelativeTime className="shrink-0 whitespace-nowrap" iso={report.createdAt} prefix="Published " ago />
          </p>
        </div>
        <Button variant="outline" size="sm" asChild>
          <a
            data-slot="reports-preview-open"
            href={readerHref}
            onClick={(e: React.MouseEvent) => { e.preventDefault(); onOpenReader(); }}
          >
            Open reader
          </a>
        </Button>
      </div>
      {doc.loading ? (
        <p role="status" className="p-6 text-xs text-muted-foreground">Loading preview…</p>
      ) : doc.error ? (
        <p role="alert" className="p-6 text-xs text-muted-foreground">{doc.error}</p>
      ) : (
        <HtmlReportFrame html={doc.content ?? ''} title={title} className="min-h-0 flex-1" />
      )}
    </section>
  );
}

function PluginReportReader({
  host, runId, reportId, report, onSelectVersion, onBack,
}: {
  host: HostBridge;
  runId: string;
  reportId: string;
  report: ReportRow | undefined;
  onSelectVersion: (id: string) => void;
  onBack: () => void;
}) {
  const { HtmlReportFrame, Button } = host.components;
  const [source, setSource] = useState(false);
  const doc = useArtifactContent(host, runId, reportId);
  const title = report ? displayTitle(report) : 'Report';
  const versions = report?.versionIds ?? [reportId];
  const downloadUrl = `${host.apiBaseUrl}/api/v1/p/${encodeURIComponent(host.projectId)}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(reportId)}?download=1`;

  return (
    <div data-route="plugin-report-reader" className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-4 py-1">
        <Button variant="ghost" onClick={onBack}>Back</Button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
        {versions.length > 1 ? (
          <select
            aria-label="Report version"
            value={reportId}
            onChange={(e) => onSelectVersion(e.target.value)}
            className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
          >
            {versions.map((vid, idx) => (
              <option key={vid} value={vid}>v{idx + 1}{idx === versions.length - 1 ? ' (Latest)' : ''}</option>
            ))}
          </select>
        ) : null}
        {!doc.loading && !doc.error ? (
          <Button variant="ghost" className="px-3 text-accent-text" onClick={() => setSource((v) => !v)}>
            {source ? 'Preview' : 'Source'}
          </Button>
        ) : null}
        <a className="inline-flex min-h-tap items-center rounded-md px-3 text-sm text-accent-text underline" href={downloadUrl}>
          Download
        </a>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {doc.loading ? (
          <p role="status" className="p-6 text-sm text-muted-foreground">Loading report…</p>
        ) : doc.error ? (
          <p role="alert" className="p-6 text-sm text-muted-foreground">{doc.error}</p>
        ) : source ? (
          <pre className="p-4 font-mono text-xs whitespace-pre-wrap text-foreground">{doc.content}</pre>
        ) : (
          <HtmlReportFrame html={doc.content ?? ''} title={title} className="min-h-0 flex-1" />
        )}
      </div>
    </div>
  );
}
