import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { AdminSettings } from '@compendiq/contracts';
import { apiFetch } from '../../shared/lib/api';
import { SkeletonFormFields } from '../../shared/components/feedback/Skeleton';

export function DrawioSettingsTab() {
  const queryClient = useQueryClient();

  const { data: adminSettings, isLoading } = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => apiFetch<AdminSettings>('/admin/settings'),
  });

  const [drawioEmbedUrl, setDrawioEmbedUrl] = useState<string | undefined>(undefined);

  const effectiveDrawioUrl = drawioEmbedUrl ?? adminSettings?.drawioEmbedUrl ?? '';
  const savedDrawioUrl = adminSettings?.drawioEmbedUrl ?? '';
  const hasChanges = drawioEmbedUrl !== undefined && drawioEmbedUrl !== savedDrawioUrl;

  const updateAdminSettings = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiFetch('/admin/settings', { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-settings'] });
      queryClient.invalidateQueries({ queryKey: ['settings', 'drawio-url'] });
      setDrawioEmbedUrl(undefined);
      toast.success('Draw.io integration settings saved.');
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Could not save Draw.io settings.'),
  });

  function handleSave() {
    if (drawioEmbedUrl === undefined) return;
    const trimmed = drawioEmbedUrl.trim();
    updateAdminSettings.mutate({
      drawioEmbedUrl: trimmed === '' ? null : trimmed,
    });
  }

  if (isLoading) {
    return <SkeletonFormFields />;
  }

  return (
    <div className="space-y-6">
      <section aria-labelledby="drawio-heading">
        <h3 id="drawio-heading" className="text-base font-semibold text-foreground">
          Draw.io Diagramming Server
        </h3>
        <p className="mt-1 max-w-[70ch] text-sm leading-6 text-muted-foreground">
          Choose the editor for diagrams opened from the reading view. The article editor always uses the bundled version.
        </p>

        <div className="mt-4 max-w-xl space-y-4 rounded-xl border border-border p-4">
          <div>
            <label className="mb-1.5 block text-sm font-medium text-foreground" htmlFor="admin-drawio-url-input">
              Embed Server URL
            </label>
            <p id="drawio-url-help" className="mb-2 text-xs leading-5 text-muted-foreground">
              Leave blank to use the bundled editor at /drawio/. To switch back, clear the URL and save.
            </p>
            <input
              id="admin-drawio-url-input"
              type="url"
              aria-describedby="drawio-url-help drawio-external-help"
              placeholder="Bundled editor (/drawio/)"
              value={effectiveDrawioUrl}
              onChange={(e) => setDrawioEmbedUrl(e.target.value)}
              className="nm-input w-full"
              data-testid="admin-drawio-url-input"
            />
          </div>

          <p id="drawio-external-help" className="text-xs leading-5 text-muted-foreground">
            <span className="font-semibold text-foreground">External editors receive diagram content.</span>{' '}
            Saving a URL does not change the security policy. For a released frontend image, copy{' '}
            <code className="wrap-anywhere">/etc/nginx/security-headers.conf</code> from the container.
            Add only the trusted editor’s HTTPS origin to <code>frame-src 'self'</code>, mount the file
            read-only at the same path and recreate the frontend container.
          </p>

          <div className="flex items-center gap-3 pt-2">
            <button
              type="button"
              onClick={handleSave}
              disabled={!hasChanges || updateAdminSettings.isPending}
              className="nm-button-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
              data-testid="admin-drawio-save-btn"
            >
              {updateAdminSettings.isPending ? 'Saving…' : 'Save'}
            </button>
            {hasChanges && (
              <button
                type="button"
                onClick={() => setDrawioEmbedUrl(undefined)}
                disabled={updateAdminSettings.isPending}
                className="nm-button-ghost px-3 py-2 text-sm"
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
