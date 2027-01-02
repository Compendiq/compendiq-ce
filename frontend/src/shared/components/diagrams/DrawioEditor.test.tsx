import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { DrawioEditor, DRAWIO_ORIGIN } from './DrawioEditor';

describe('DrawioEditor', () => {
  const defaultXml = '<mxGraphModel><root></root></mxGraphModel>';
  const defaultOnSave = vi.fn().mockResolvedValue(undefined);
  const defaultOnClose = vi.fn();

  // Helper to simulate postMessage from the draw.io iframe
  function postFromDrawio(data: Record<string, unknown>, origin = DRAWIO_ORIGIN) {
    const event = new MessageEvent('message', {
      origin,
      source: screen.getByTestId<HTMLIFrameElement>('drawio-iframe').contentWindow,
      data: JSON.stringify(data),
    });
    window.dispatchEvent(event);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders the overlay and iframe', () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    expect(screen.getByTestId('drawio-editor-overlay')).toBeTruthy();
    expect(screen.getByTestId('drawio-iframe')).toBeTruthy();
  });

  it('shows loading spinner initially', () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    expect(screen.getByTestId('drawio-loading')).toBeTruthy();
  });

  it('sends load action with XML when iframe sends init event', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    // Mock the iframe's contentWindow.postMessage
    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    await act(async () => {
      postFromDrawio({ event: 'init' });
    });

    expect(postMessageSpy).toHaveBeenCalledWith(
      JSON.stringify({ action: 'load', xml: defaultXml }),
      DRAWIO_ORIGIN,
    );
  });

  it('hides loading spinner after init event', async () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    // Stub iframe contentWindow
    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      writable: true,
    });

    await act(async () => {
      postFromDrawio({ event: 'init' });
    });

    expect(screen.queryByTestId('drawio-loading')).toBeNull();
  });

  it('requests PNG export when save event is received', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    const updatedXml = '<mxGraphModel><root><updated/></root></mxGraphModel>';

    await act(async () => {
      postFromDrawio({ event: 'init' });
    });

    postMessageSpy.mockClear();

    await act(async () => {
      postFromDrawio({ event: 'save', xml: updatedXml });
    });

    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.stringContaining('"action":"export"'),
      DRAWIO_ORIGIN,
    );

    const exportMsg = JSON.parse(postMessageSpy.mock.calls[0][0]);
    expect(exportMsg.format).toBe('xmlpng');
    expect(exportMsg.xml).toBe(updatedXml);
  });

  it('calls onSave with data URI and XML when export event is received', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    const updatedXml = '<mxGraphModel><root><saved/></root></mxGraphModel>';
    const dataUri = 'data:image/png;base64,iVBORw0KGgo...';

    // Init -> Save -> Export sequence
    await act(async () => {
      postFromDrawio({ event: 'init' });
    });
    await act(async () => {
      postFromDrawio({ event: 'save', xml: updatedXml });
    });
    await act(async () => {
      postFromDrawio({ event: 'export', data: dataUri });
    });

    await waitFor(() => {
      expect(defaultOnSave).toHaveBeenCalledWith(dataUri, updatedXml);
    });
  });

  it('sends exit action after onSave completes', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    await act(async () => {
      postFromDrawio({ event: 'init' });
    });
    await act(async () => {
      postFromDrawio({ event: 'save', xml: defaultXml });
    });
    await act(async () => {
      postFromDrawio({ event: 'export', data: 'data:image/png;base64,abc' });
    });

    await waitFor(() => {
      const calls = postMessageSpy.mock.calls.map(([msg]: [string]) => JSON.parse(msg));
      const exitCall = calls.find((c: Record<string, unknown>) => c.action === 'exit');
      expect(exitCall).toBeTruthy();
    });
  });

  it('calls onClose when exit event is received from iframe', async () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    await act(async () => {
      postFromDrawio({ event: 'exit' });
    });

    expect(defaultOnClose).toHaveBeenCalled();
  });

  it('ignores messages from non-drawio origins', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    // Message from wrong origin
    const event = new MessageEvent('message', {
      origin: 'https://evil.example.com',
      source: iframe.contentWindow,
      data: JSON.stringify({ event: 'init' }),
    });
    window.dispatchEvent(event);

    // Should NOT have sent a load message
    expect(postMessageSpy).not.toHaveBeenCalled();
    // Loading spinner should still be visible
    expect(screen.getByTestId('drawio-loading')).toBeTruthy();
  });

  it('ignores malformed message data', async () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    // Send non-JSON data from correct origin
    const event = new MessageEvent('message', {
      origin: DRAWIO_ORIGIN,
      source: screen.getByTestId<HTMLIFrameElement>('drawio-iframe').contentWindow,
      data: 'not-json',
    });

    // Should not throw
    expect(() => window.dispatchEvent(event)).not.toThrow();
    expect(screen.getByTestId('drawio-loading')).toBeTruthy();
  });

  it('calls onClose on Escape key when no unsaved changes', async () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(defaultOnClose).toHaveBeenCalled();
    // No discard dialog when there is nothing to discard.
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  // Escape with unsaved changes opens the shared ConfirmDialog (replaces
  // native confirm()). Crucially, the dialog must NOT unmount the editor —
  // the iframe (and the user's unsaved diagram state) stays alive while the
  // dialog is open.
  it('shows the discard ConfirmDialog on Escape when there are unsaved changes, keeping the editor mounted', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    // Trigger autosave event to mark unsaved changes
    await act(async () => {
      postFromDrawio({ event: 'init' });
    });
    await act(async () => {
      postFromDrawio({ event: 'autosave' });
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    expect(screen.getByText('Discard unsaved changes?')).toBeTruthy();
    // Editor (and its iframe) must remain mounted behind the dialog.
    expect(screen.getByTestId('drawio-iframe')).toBeTruthy();
    expect(defaultOnClose).not.toHaveBeenCalled();
  });

  it('confirming the discard dialog closes the editor', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    await act(async () => {
      postFromDrawio({ event: 'init' });
    });
    await act(async () => {
      postFromDrawio({ event: 'autosave' });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    });

    expect(defaultOnClose).toHaveBeenCalled();
  });

  it('does not close when the discard dialog is cancelled; editor stays usable', async () => {
    const postMessageSpy = vi.fn();
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      writable: true,
    });

    await act(async () => {
      postFromDrawio({ event: 'init' });
    });
    await act(async () => {
      postFromDrawio({ event: 'autosave' });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
    });

    expect(defaultOnClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(screen.getByTestId('drawio-iframe')).toBeTruthy();
  });

  it('renders iframe with self-hosted draw.io URL', () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    expect(new URL(iframe.src)).toMatchObject({ origin: window.location.origin, pathname: '/drawio/' });
    expect(iframe.src).toContain('embed=1');
    expect(iframe.src).toContain('proto=json');
    expect(iframe.src).toContain('offline=1');
    expect(iframe.src).toContain('stealth=1');
  });

  it('renders iframe with correct sandbox flags including allow-modals', () => {
    render(
      <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
    );

    const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
    const sandbox = iframe.getAttribute('sandbox') ?? '';
    expect(sandbox).toContain('allow-scripts');
    expect(sandbox).toContain('allow-same-origin');
    expect(sandbox).toContain('allow-popups');
    expect(sandbox).toContain('allow-forms');
    expect(sandbox).toContain('allow-modals');
    expect(sandbox).toContain('allow-downloads');
  });

  describe('init timeout', () => {
    it('shows error state after 15 seconds if init event never arrives', async () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      expect(screen.getByTestId('drawio-loading')).toBeTruthy();
      expect(screen.queryByTestId('drawio-error')).toBeNull();

      // Advance past the timeout
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.queryByTestId('drawio-loading')).toBeNull();
      expect(screen.getByTestId('drawio-error')).toBeTruthy();
    });

    it('does not show error if init arrives before timeout', async () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: vi.fn() },
        writable: true,
      });

      // Init arrives after 5 seconds (before 15s timeout)
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      await act(async () => {
        postFromDrawio({ event: 'init' });
      });

      // Advance past the timeout
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.queryByTestId('drawio-error')).toBeNull();
    });

    it('retry button reloads the iframe and resets to loading state', async () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      // Trigger timeout
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.getByTestId('drawio-error')).toBeTruthy();

      // Click retry
      await act(async () => {
        fireEvent.click(screen.getByText('Retry'));
      });

      // Should be back in loading state
      expect(screen.getByTestId('drawio-loading')).toBeTruthy();
      expect(screen.queryByTestId('drawio-error')).toBeNull();
    });

    it('close button in error state calls onClose', async () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      // Trigger timeout
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });

      await act(async () => {
        fireEvent.click(screen.getByText('Close'));
      });

      expect(defaultOnClose).toHaveBeenCalled();
    });
  });

  // ========================
  // Timeout / error state tests
  // ========================

  describe('init timeout and error state', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('transitions to error state after 15s with no init event', () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      // Should start in loading state
      expect(screen.getByTestId('drawio-loading')).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.getByRole('alert')).toHaveTextContent('bundled draw.io editor at /drawio/');
      expect(screen.queryByTestId('drawio-loading')).toBeNull();
    });

    it('gives a late configured frame its own deadline and ignores stale init messages after Retry', async () => {
      const pending = Promise.withResolvers<string>();
      render(
        <DrawioEditor
          xml={defaultXml}
          onSave={defaultOnSave}
          onClose={defaultOnClose}
          loadDrawioUrl={() => pending.promise}
        />,
      );
      act(() => { vi.advanceTimersByTime(14_000); });
      expect(screen.queryByTestId('drawio-iframe')).toBeNull();
      await act(async () => pending.resolve('https://draw.example.org/private-path?tenant=private-value'));
      const stale = screen.getByTestId<HTMLIFrameElement>('drawio-iframe').contentWindow;
      act(() => { vi.advanceTimersByTime(14_999); });
      expect(screen.getByTestId('drawio-loading')).toBeVisible();
      act(() => { vi.advanceTimersByTime(1); });

      const error = screen.getByRole('alert');
      expect(error).toHaveTextContent('configured draw.io editor');
      expect(error).not.toHaveTextContent(/draw\.example\.org|private|\/drawio\/|bundled/i);
      fireEvent.click(screen.getByTestId('drawio-retry-btn'));
      const origin = 'https://draw.example.org';
      const frame = screen.getByTestId<HTMLIFrameElement>('drawio-iframe');
      expect(new URL(frame.src).origin).toBe(origin);
      fireEvent(window, new MessageEvent('message', { origin, source: stale, data: '{"event":"init"}' }));
      expect(screen.getByTestId('drawio-loading')).toBeVisible();
      act(() => { vi.advanceTimersByTime(15_000); });
      expect(screen.getByRole('alert')).toHaveTextContent('configured draw.io editor');
    });

    it('bounds a stalled settings request and ignores its late response after Retry', async () => {
      const pending = Promise.withResolvers<string>();
      const lookup = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('');
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} loadDrawioUrl={lookup} />,
      );
      act(() => { vi.advanceTimersByTime(15_000); });
      expect(screen.getByRole('alert')).toHaveTextContent('editor settings');
      expect(screen.queryByTestId('drawio-iframe')).toBeNull();
      await act(async () => { fireEvent.click(screen.getByTestId('drawio-retry-btn')); });
      const frame = screen.getByTestId<HTMLIFrameElement>('drawio-iframe');
      act(() => postFromDrawio({ event: 'init' }));
      await act(async () => pending.resolve('https://old.example.org'));
      act(() => { vi.advanceTimersByTime(15_000); });
      expect(screen.getByTestId('drawio-iframe')).toBe(frame);
      expect(new URL(frame.src)).toMatchObject({ origin: window.location.origin, pathname: '/drawio/' });
      expect(screen.queryByTestId('drawio-error')).toBeNull();
    });

    it('does NOT transition to error if init event arrives before 15s', async () => {
      const postMessageSpy = vi.fn();
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      const iframe = screen.getByTestId('drawio-iframe') as HTMLIFrameElement;
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageSpy },
        writable: true,
      });

      // Receive init before the timeout fires
      await act(async () => {
        postFromDrawio({ event: 'init' });
      });

      // Advance past the timeout period
      act(() => {
        vi.advanceTimersByTime(15_000);
      });

      // Should still be in ready state, not error state
      expect(screen.queryByTestId('drawio-error')).toBeNull();
      expect(screen.queryByTestId('drawio-loading')).toBeNull();
    });

    it('clears the timeout when the component unmounts', () => {
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      const { unmount } = render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      unmount();

      expect(clearTimeoutSpy).toHaveBeenCalled();
    });

    it('shows retry and close buttons in error state', () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      act(() => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.getByTestId('drawio-retry-btn')).toBeTruthy();
      expect(screen.getByTestId('drawio-close-btn')).toBeTruthy();
    });

    it('clicking Retry resets from error to loading state', async () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      // Trigger error state
      act(() => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.getByTestId('drawio-error')).toBeTruthy();

      // Click retry
      await act(async () => {
        screen.getByTestId('drawio-retry-btn').click();
      });

      // Should be back in loading state
      expect(screen.getByTestId('drawio-loading')).toBeTruthy();
      expect(screen.queryByTestId('drawio-error')).toBeNull();
    });

    it('clicking Close in error state calls onClose', async () => {
      render(
        <DrawioEditor xml={defaultXml} onSave={defaultOnSave} onClose={defaultOnClose} />,
      );

      act(() => {
        vi.advanceTimersByTime(15_000);
      });

      await act(async () => {
        screen.getByTestId('drawio-close-btn').click();
      });

      expect(defaultOnClose).toHaveBeenCalled();
    });
  });

  describe('reading-view editor selection', () => {
    const customOrigin = 'https://my-drawio.internal';
    const customUrl = `${customOrigin}`;

    it('renders the configured iframe after resolving the override', async () => {
      render(
        <DrawioEditor
          xml={defaultXml}
          onSave={defaultOnSave}
          onClose={defaultOnClose}
          loadDrawioUrl={async () => `${customUrl}/editor?lang=fr#diagram`}
        />,
      );

      const iframe = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
      const url = new URL(iframe.src);
      expect(url).toMatchObject({ origin: customOrigin, pathname: '/editor/', hash: '#diagram' });
      expect(url.searchParams.get('lang')).toBe('fr');
      expect(url.searchParams.get('embed')).toBe('1');
    });

    it('accepts messages from the configured origin', async () => {
      const postMessageSpy = vi.fn();
      render(
        <DrawioEditor
          xml={defaultXml}
          onSave={defaultOnSave}
          onClose={defaultOnClose}
          loadDrawioUrl={async () => customUrl}
        />,
      );

      const iframe = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageSpy },
        writable: true,
      });

      // Simulate init from custom origin
      await act(async () => {
        postFromDrawio({ event: 'init' }, customOrigin);
      });

      // Should transition to ready and send load action
      expect(postMessageSpy).toHaveBeenCalledWith(
        JSON.stringify({ action: 'load', xml: defaultXml }),
        customOrigin,
      );
      expect(screen.queryByTestId('drawio-loading')).toBeNull();
    });

    it('rejects messages from the default origin when an override is set', async () => {
      const postMessageSpy = vi.fn();
      render(
        <DrawioEditor
          xml={defaultXml}
          onSave={defaultOnSave}
          onClose={defaultOnClose}
          loadDrawioUrl={async () => customUrl}
        />,
      );

      const iframe = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageSpy },
        writable: true,
      });

      // Send init from the DEFAULT origin (should be rejected — origin spoofing)
      await act(async () => {
        postFromDrawio({ event: 'init' }, DRAWIO_ORIGIN);
      });

      // Should NOT have sent a load message
      expect(postMessageSpy).not.toHaveBeenCalled();
      // Loading spinner should still be visible
      expect(screen.getByTestId('drawio-loading')).toBeTruthy();
    });

    it('falls back to the default origin for an invalid URL', async () => {
      const postMessageSpy = vi.fn();
      render(
        <DrawioEditor
          xml={defaultXml}
          onSave={defaultOnSave}
          onClose={defaultOnClose}
          loadDrawioUrl={async () => 'not-a-valid-url'}
        />,
      );

      const iframe = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
      expect(new URL(iframe.src)).toMatchObject({ origin: window.location.origin, pathname: '/drawio/' });
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageSpy },
        writable: true,
      });

      // Message from default origin should be accepted (fallback)
      await act(async () => {
        postFromDrawio({ event: 'init' }, DRAWIO_ORIGIN);
      });

      expect(postMessageSpy).toHaveBeenCalledWith(
        JSON.stringify({ action: 'load', xml: defaultXml }),
        DRAWIO_ORIGIN,
      );
    });
  });
});
