import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { RetentionWindowsSection } from './RetentionWindowsSection';
import { useAuthStore } from '../../stores/auth-store';

let settings: Record<string, unknown>;
let answer: Record<string, unknown> | undefined;
let writes: Record<string, unknown>[];
function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><RetentionWindowsSection /></QueryClientProvider>);
  return client;
}
beforeEach(() => {
  settings = { pageVersionsRetentionDays: 90, pageVersionsAgeRule: 'active' };
  answer = undefined; writes = [];
  useAuthStore.getState().setAuth('test-token', { id: '1', username: 'admin', role: 'admin' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push(body);
      const response = answer ?? { message: 'Saved', applied: body };
      if (answer === undefined) Object.assign(settings, body);
      return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify(settings), { headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => { vi.restoreAllMocks(); useAuthStore.getState().clearAuth(); });

describe('page version retention row (#2118)', () => {
  it('does not render a note when age-based removal is active', async () => {
    show();
    const input = await screen.findByLabelText('Page version history retention (days)');
    expect(document.getElementById('page-versions-retention-note')).toBeNull();
    expect(input.getAttribute('aria-describedby')?.split(' ')).not.toContain('page-versions-retention-note');
    expect(screen.getByText(/Local versions are included and cannot be recovered once removed/)).toBeInTheDocument();
  });
  it.each([
    ['enterprise', 'Not applied on Enterprise: the age of page versions is governed by the Page Versions policy under Data Retention Policies (a licensed feature). This value is saved but has no effect; the per-page limit still applies.'],
    ['enterprise_load_failed', 'Not applied: the Enterprise package failed to load on this server, so age-based removal is switched off. Check the backend log. Only the per-page limit removes versions until this is fixed.'],
    ['edition_unknown', 'Not applied yet: this server has not finished starting, so age-based removal is switched off for now.'],
  ])('describes the input with its inactive %s note', async (reason, copy) => {
    settings = { ...settings, pageVersionsAgeRule: 'inactive', pageVersionsAgeRuleReason: reason };
    show();
    const input = await screen.findByLabelText('Page version history retention (days)');
    const note = screen.getByText(copy);
    expect(note.id).toBe('page-versions-retention-note');
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(note.id);
    expect(screen.getByText(/Local versions are included and cannot be recovered once removed/)).toBeInTheDocument();
  });
  it.each(['pageVersionsRetentionDays', 'pageVersionsAgeRule'])('missing %s means unavailable, never a default or inactive', async missing => {
    delete settings[missing]; show();
    await screen.findByText('Not available: this server version does not support age-based removal of page versions.');
    expect(screen.queryByLabelText('Page version history retention (days)')).not.toBeInTheDocument();
  });
  it.each(['0', '6', '3651', '1.5', ''])('rejects %j on blur without sending a PUT', async value => {
    show(); const input = await screen.findByLabelText('Page version history retention (days)');
    fireEvent.change(input, { target: { value } });
    expect(screen.queryByText('Enter a whole number from 7 to 3650.')).not.toBeInTheDocument();
    fireEvent.blur(input);
    expect(screen.getByText('Enter a whole number from 7 to 3650.')).toBeInTheDocument();
    await act(async () => { fireEvent.submit(screen.getByTestId('page-versions-retention-section')); });
    expect(writes).toEqual([]);
  });
  it.each([7, 3650])('saves only its own field and confirms %i from the echo', async days => {
    const success = vi.spyOn(toast, 'success'); const client = show();
    const input = await screen.findByLabelText('Page version history retention (days)');
    fireEvent.change(input, { target: { value: String(days) } });
    fireEvent.click(screen.getByTestId('page-versions-retention-save-btn'));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Page version retention updated'));
    expect(writes).toEqual([{ pageVersionsRetentionDays: days }]);
    expect(client.getQueryData(['admin-settings'])).toMatchObject({ pageVersionsRetentionDays: days });
  });
  it.each([{ message: 'No changes' }, { message: 'Saved', applied: { pageVersionsRetentionDays: 30 } }])(
    'retains the draft and cache without success when PUT does not echo the submitted value: %j', async response => {
      answer = response; const success = vi.spyOn(toast, 'success'); const client = show();
      const input = await screen.findByLabelText('Page version history retention (days)');
      fireEvent.change(input, { target: { value: '120' } });
      fireEvent.click(screen.getByTestId('page-versions-retention-save-btn'));
      await screen.findByRole('alert');
      expect(input).toHaveValue(120); expect(success).not.toHaveBeenCalled();
      expect(client.getQueryData(['admin-settings'])).toMatchObject({ pageVersionsRetentionDays: 90 });
    },
  );
});
