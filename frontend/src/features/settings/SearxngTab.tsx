import { useState, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Search, CheckCircle2, XCircle, Loader2, ExternalLink } from 'lucide-react';
import {
  SEARXNG_MAX_RESULTS_DEFAULT,
  SEARXNG_MAX_RESULTS_MAX,
  SEARXNG_MAX_RESULTS_MIN,
  SearxngContactUrlSchema,
  type SearxngSettings,
} from '@compendiq/contracts';
import { apiFetch } from '../../shared/lib/api';
import { Button } from '../../shared/components/Button';
import { SkeletonFormFields } from '../../shared/components/feedback/Skeleton';

interface TestResult {
  ok: boolean;
  resultCount?: number;
  sample?: Array<{ title: string; url: string }>;
  error?: string;
}

export function SearxngTab() {
  const queryClient = useQueryClient();
  const { data: settings, isLoading } = useQuery<SearxngSettings>({
    queryKey: ['admin', 'searxng'],
    queryFn: () => apiFetch('/admin/searxng'),
  });

  const [form, setForm] = useState<SearxngSettings>({ maxResults: SEARXNG_MAX_RESULTS_DEFAULT, categories: 'general' });
  const [isDirty, setIsDirty] = useState(false);

  useEffect(() => { if (settings) { setForm(settings); setIsDirty(false); } }, [settings]);

  const updateField = <K extends keyof SearxngSettings>(key: K, value: SearxngSettings[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
  };
  // The public contact URL is only offered when the backend manages it: GET
  // returns the key (possibly '') for a managed instance and omits it when
  // unsupported, so an unmanaged instance never sees or sends the field.
  const contactUrlManaged = typeof settings?.contactUrl === 'string';
  const contactUrlValue = form.contactUrl ?? '';
  // Surrounding whitespace from a paste is dropped; the shared schema still
  // rejects anything else (inner whitespace, non-https, credentials, ...).
  const contactUrlResult = SearxngContactUrlSchema.safeParse(contactUrlValue.trim());
  const contactUrlError = contactUrlManaged && !contactUrlResult.success
    ? (contactUrlResult.error.issues[0]?.message ?? 'Enter an https:// public contact page, or leave blank')
    : null;

  const saveMutation = useMutation({
    mutationFn: (body: Partial<SearxngSettings>) => apiFetch('/admin/searxng', { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['admin', 'searxng'] }); toast.success('SearXNG settings saved'); setIsDirty(false); },
    onError: (err) => toast.error(err.message),
  });

  const testMutation = useMutation<TestResult>({
    mutationFn: () => apiFetch('/admin/searxng/test', { method: 'POST' }),
    onSuccess: (data) => {
      if (data.ok) { toast.success(`Connected! ${data.resultCount} results`); }
      else { toast.error(`Test failed: ${data.error}`); }
    },
    onError: (err) => toast.error(err.message),
  });

  if (isLoading) return <SkeletonFormFields />;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Search size={20} className="text-action" />
        <div>
          <h3 className="text-base font-semibold">SearXNG Web Search Engine</h3>
          <p className="text-sm text-muted-foreground">Self-hosted meta-search engine used by the MCP sidecar for web search queries.</p>
        </div>
      </div>

      {/* The SearXNG endpoint is deployment configuration (SEARXNG_URL on the
          mcp-docs service), not an admin setting: nothing in the app may
          redirect outbound search traffic (#1769). Test stays here — it runs a
          search against that endpoint with the saved categories. */}
      <div className="flex items-center justify-between gap-4">
        <p id="searxng-url-note" className="text-sm text-muted-foreground" data-testid="searxng-url-note">
          The SearXNG URL is set by the operator via{' '}
          <code className="rounded bg-foreground/10 px-1 text-xs">SEARXNG_URL</code> on the mcp-docs service.
        </p>
        <button onClick={() => testMutation.mutate()} disabled={testMutation.isPending}
          aria-describedby="searxng-url-note"
          className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-foreground/[0.03] px-3 py-2 text-sm hover:bg-foreground/[0.06] disabled:opacity-50" data-testid="searxng-test">
          {testMutation.isPending ? <Loader2 size={14} className="animate-spin" />
            : testMutation.data?.ok ? <CheckCircle2 size={14} className="text-success" />
            : testMutation.data && !testMutation.data.ok ? <XCircle size={14} className="text-destructive" />
            : <ExternalLink size={14} />}
          Test
        </button>
      </div>

      {testMutation.data?.ok && testMutation.data.sample && (
        <div className="rounded-lg border border-success/30 bg-success/10 p-3">
          <p className="text-sm font-medium text-success">Connection successful ({testMutation.data.resultCount} results)</p>
          <ul className="mt-1 space-y-1 text-xs text-success/80">
            {testMutation.data.sample.map((s, i) => <li key={i}>{s.title}</li>)}
          </ul>
        </div>
      )}

      {testMutation.data && !testMutation.data.ok && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3">
          <p className="text-sm text-destructive">{testMutation.data.error}</p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label htmlFor="searxng-max-results" className="mb-1.5 block text-sm font-medium">Max Results</label>
          <input id="searxng-max-results" type="number" value={form.maxResults}
            onChange={(e) => {
              // Same treatment as the per-user stream cap (LlmTab): keep typed values
              // inside the range the backend and the sidecar accept; ignore non-numbers.
              const v = parseInt(e.target.value, 10);
              if (Number.isFinite(v)) {
                updateField('maxResults', Math.min(SEARXNG_MAX_RESULTS_MAX, Math.max(SEARXNG_MAX_RESULTS_MIN, v)));
              }
            }}
            min={SEARXNG_MAX_RESULTS_MIN} max={SEARXNG_MAX_RESULTS_MAX} step={1}
            aria-describedby="searxng-max-results-help"
            className="w-full rounded-lg border border-border bg-foreground/[0.03] px-3 py-2 text-sm outline-none focus:border-primary/50" data-testid="searxng-max-results" />
          <p id="searxng-max-results-help" className="mt-1 text-xs text-muted-foreground">
            Results requested from SearXNG per search ({SEARXNG_MAX_RESULTS_MIN}–{SEARXNG_MAX_RESULTS_MAX}). Only the top two are fetched and passed to the model.
          </p>
        </div>
        <div>
          <label htmlFor="searxng-categories" className="mb-1.5 block text-sm font-medium">Search Categories</label>
          <input id="searxng-categories" value={form.categories} onChange={(e) => updateField('categories', e.target.value)}
            aria-describedby="searxng-categories-help"
            className="w-full rounded-lg border border-border bg-foreground/[0.03] px-3 py-2 text-sm outline-none focus:border-primary/50"
            placeholder="general" data-testid="searxng-categories" />
          <p id="searxng-categories-help" className="mt-1 text-xs text-muted-foreground">
            SearXNG category names in lowercase, separated by commas without spaces — for example{' '}
            <code className="rounded bg-foreground/10 px-1 text-xs">general,it</code>. Sent with every web search.
          </p>
        </div>
      </div>

      {contactUrlManaged && (
        <div>
          <label htmlFor="searxng-contact-url" className="mb-1.5 block text-sm font-medium">Public contact URL</label>
          <input id="searxng-contact-url" type="url" inputMode="url" autoComplete="off" spellCheck={false}
            value={contactUrlValue}
            onChange={(e) => updateField('contactUrl', e.target.value)}
            aria-invalid={contactUrlError ? true : undefined}
            aria-describedby={contactUrlError ? 'searxng-contact-url-help searxng-contact-url-error' : 'searxng-contact-url-help'}
            className="w-full rounded-lg border border-border bg-foreground/[0.03] px-3 py-2 text-sm outline-none focus:border-primary/50"
            placeholder="https://example.com/contact" data-testid="searxng-contact-url" />
          {contactUrlError && (
            <p id="searxng-contact-url-error" role="alert" className="mt-1 text-xs text-destructive" data-testid="searxng-contact-url-error">
              {contactUrlError}
            </p>
          )}
          <p id="searxng-contact-url-help" className="mt-1 text-xs text-muted-foreground">
            An https:// page where the operators of other services can reach whoever runs this instance. It is shared
            externally: Wikipedia and OpenStreetMap receive it with search requests, and both engines require it. Saving
            reloads the search service automatically and briefly interrupts web search. While this is blank, both
            Wikipedia and OpenStreetMap stay turned off.
          </p>
        </div>
      )}

      <div className="rounded-lg border border-info/30 bg-info/10 p-3 text-sm text-info">
        <p className="font-medium">How web search works</p>
        {/* Full-strength text-info: /80 measured 4.11:1 over the bg-info/10
            tint — under AA at 12px. workspace-themes.test.ts bans text-info/NN. */}
        <p className="mt-1 text-xs text-info">
          When users enable &quot;Search web for reference material&quot; in any AI mode, the MCP sidecar queries SearXNG,
          fetches the top results, and injects them into the LLM prompt as verified reference material.
        </p>
      </div>

      {isDirty && (
        <div className="sticky bottom-0 flex justify-end border-t border-border bg-card pt-4">
          <Button
            onClick={() => saveMutation.mutate(contactUrlManaged ? { ...form, contactUrl: contactUrlValue.trim() } : form)}
            disabled={saveMutation.isPending || contactUrlError !== null}
            isLoading={saveMutation.isPending}
            variant="primary"
            data-testid="searxng-save"
          >
            Save SearXNG Settings
          </Button>
        </div>
      )}
    </div>
  );
}
