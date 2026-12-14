import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { SearxngTab } from './SearxngTab';

// Mock auth store
const authState = { user: { role: 'admin' }, accessToken: 'test-token', setAuth: vi.fn(), clearAuth: vi.fn() };
vi.mock('../../stores/auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (state: typeof authState) => unknown) => selector(authState),
    { getState: () => authState },
  ),
}));

/** Answers GET/PUT /admin/searxng with the given saved settings and records PUT bodies. */
function mockSearxngApi(saved: Record<string, unknown>) {
  const putBodies: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/admin/searxng') && init?.method === 'PUT') {
      putBodies.push(JSON.parse(String(init.body)));
      return json({ message: 'SearXNG settings updated' });
    }
    if (url.endsWith('/admin/searxng')) return json(saved);
    return new Response('Not found', { status: 404 });
  });
  return putBodies;
}

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    );
  };
}

describe('SearxngTab — public contact URL', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('is hidden when the backend does not return contactUrl', async () => {
    mockSearxngApi({ maxResults: 5, categories: 'general' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    await screen.findByTestId('searxng-max-results');
    expect(screen.queryByTestId('searxng-contact-url')).not.toBeInTheDocument();
  });

  it('is shown empty when the backend manages it and returns an empty string', async () => {
    mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: '' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    const input = await screen.findByTestId('searxng-contact-url');
    expect(input).toHaveValue('');
    expect(input).toHaveAccessibleName('Public contact URL');
  });

  it('explains external sharing, the automatic reload and what a blank value does', async () => {
    mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: '' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    const input = await screen.findByTestId('searxng-contact-url');
    const description = input.getAttribute('aria-describedby') ?? '';
    expect(description).toContain('searxng-contact-url-help');
    expect(input).toHaveAccessibleDescription(/shared\s+externally/);
    expect(input).toHaveAccessibleDescription(/reloads the search service automatically/);
    expect(input).toHaveAccessibleDescription(/blank, both\s+Wikipedia and OpenStreetMap stay turned off/);
  });

  it('saves a valid URL together with the other settings', async () => {
    const putBodies = mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: '' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    fireEvent.change(await screen.findByTestId('searxng-contact-url'), { target: { value: 'https://wiki.example.com/contact' } });
    fireEvent.click(screen.getByTestId('searxng-save'));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({ maxResults: 5, categories: 'general', contactUrl: 'https://wiki.example.com/contact' });
  });

  it('drops whitespace around a pasted URL before saving', async () => {
    const putBodies = mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: '' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    fireEvent.change(await screen.findByTestId('searxng-contact-url'), { target: { value: '  https://wiki.example.com/contact \n' } });
    expect(screen.queryByTestId('searxng-contact-url-error')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('searxng-save'));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toMatchObject({ contactUrl: 'https://wiki.example.com/contact' });
  });

  it('sends an empty string to clear a saved URL', async () => {
    const putBodies = mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: 'https://wiki.example.com/contact' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    const input = await screen.findByTestId('searxng-contact-url');
    expect(input).toHaveValue('https://wiki.example.com/contact');
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByTestId('searxng-contact-url-error')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('searxng-save'));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toMatchObject({ contactUrl: '' });
  });

  it.each([
    ['plain http', 'http://wiki.example.com/contact'],
    ['embedded credentials', 'https://user:pass@wiki.example.com/contact'],
    ['a query string', 'https://wiki.example.com/contact?a=1'],
    ['a fragment', 'https://wiki.example.com/contact#top'],
    ['inner whitespace', 'https://wiki.example.com/con tact'],
    ['not a URL', 'contact me'],
  ])('rejects %s and blocks saving', async (_label, value) => {
    const putBodies = mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: '' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    const input = await screen.findByTestId('searxng-contact-url');
    fireEvent.change(input, { target: { value } });

    expect(await screen.findByTestId('searxng-contact-url-error')).toBeInTheDocument();
    expect(input).toBeInvalid();
    expect(screen.getByTestId('searxng-save')).toBeDisabled();

    fireEvent.click(screen.getByTestId('searxng-save'));
    expect(putBodies).toHaveLength(0);
  });

  it('re-enables saving once an invalid value is corrected', async () => {
    mockSearxngApi({ maxResults: 5, categories: 'general', contactUrl: '' });
    render(<SearxngTab />, { wrapper: createWrapper() });

    const input = await screen.findByTestId('searxng-contact-url');
    fireEvent.change(input, { target: { value: 'http://wiki.example.com' } });
    expect(screen.getByTestId('searxng-save')).toBeDisabled();

    fireEvent.change(input, { target: { value: 'https://wiki.example.com' } });
    expect(screen.queryByTestId('searxng-contact-url-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('searxng-save')).toBeEnabled();
  });
});
