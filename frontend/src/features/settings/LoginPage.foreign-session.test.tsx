import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import { LOGOUT_ACCOUNT_MISMATCH_CODE } from '@compendiq/contracts';
import { LoginPage } from './LoginPage';
import { AUTH_STORAGE_KEY, useAuthStore } from '../../stores/auth-store';
import { logoutApi, refreshAccessTokenOnce, RefreshInvalidatedError } from '../../shared/lib/api';

/**
 * #2179 review R3: after a sign-out ended only this tab's session, a sign-in
 * whose success answer is unusable shows the page's error and leaves the tab
 * behind its barrier; the next valid sign-in works. Real LoginPage, auth
 * store and api client; only the network (fetch) is stubbed.
 */

const A = { id: '11111111-1111-4111-8111-111111111111', username: 'alice', role: 'user' as const };
const B = { id: '22222222-2222-4222-8222-222222222222', username: 'bob', role: 'user' as const };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  useAuthStore.getState().setAuth('reset-token', A);
  useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  localStorage.clear();
});

describe('LoginPage after a foreign-session end', () => {
  it('shows its error for an unusable success answer, keeps the barrier, and signs in with the next valid one', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ state: { user: B, isAuthenticated: true }, version: 1 }));
    const loginAnswers = [
      json({ accessToken: 'tok', user: {} }),
      json({ accessToken: 'a-token-2', user: A }),
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/logout') {
        return json({ statusCode: 409, message: 'refused', code: LOGOUT_ACCOUNT_MISMATCH_CODE }, 409);
      }
      if (url === '/api/auth/login-page-config') return json({ variant: 'local-loop' });
      if (url === '/api/auth/oidc/config') return json({ enabled: false, issuer: null, name: null, enterpriseRequired: false });
      if (url === '/api/auth/registration-policy') return json({ allowRegistration: false });
      if (url === '/api/auth/login') return loginAnswers.shift()!;
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    const blob = localStorage.getItem(AUTH_STORAGE_KEY);

    render(
      <LazyMotion features={domAnimation}>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/" element={<h1>Home</h1>} />
          </Routes>
        </MemoryRouter>
      </LazyMotion>,
    );
    const signIn = () => {
      fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'alice' } });
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret-password' } });
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    };

    signIn();
    // The page's own sign-in error (its generic message for a non-API failure).
    expect(await screen.findByRole('alert')).toHaveAttribute('id', 'login-error');
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null, user: null });
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(blob);
    await expect(refreshAccessTokenOnce()).rejects.toBeInstanceOf(RefreshInvalidatedError);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/auth/refresh')).toHaveLength(0);

    signIn();
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: A, accessToken: 'a-token-2' });
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)!).state.user).toEqual(A);
  });
});
