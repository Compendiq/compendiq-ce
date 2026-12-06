import { useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { BarChart3, Compass, Keyboard, LogOut, Settings, User } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuthStore } from '../../../stores/auth-store';
import { useKeyboardShortcutsStore } from '../../../stores/keyboard-shortcuts-store';
import { useOnboardingActions } from '../../hooks/use-onboarding';
import { logoutApi } from '../../lib/api';
import { ConfirmDialog } from '../ConfirmDialog';
import { ShortcutHint } from '../ShortcutHint';

export function UserMenu({ align = 'end' }: { align?: 'start' | 'end' } = {}) {
  const user = useAuthStore((s) => s.user);
  const navigate = useNavigate();
  const openShortcuts = useKeyboardShortcutsStore((s) => s.open);
  const { reopen: reopenOnboarding } = useOnboardingActions();
  const [signOutOpen, setSignOutOpen] = useState(false);

  // A marked 503 means sign-out is not confirmed and the server kept the
  // session: say so and offer a retry instead of pretending the user is
  // signed out. The attempt and its Retry are bound to the account that
  // confirmed; once the tab shows another account, the Retry does nothing
  // for it (the toast still dismisses on click).
  const signOut = (expectedUserId: string | null) => {
    logoutApi(expectedUserId).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : 'Sign-out did not complete. Please try again.', {
        action: { label: 'Retry', onClick: () => signOut(expectedUserId) },
      });
    });
  };

  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="nm-icon-button"
            aria-label={user?.username ? `${user.username} menu` : 'Account menu'}
          >
            <div
              className="flex h-7 w-7 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground"
              data-testid="user-avatar-initial"
            >
              {user?.username?.charAt(0).toUpperCase() ?? '?'}
            </div>
          </button>
        </DropdownMenu.Trigger>

        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align={align}
            sideOffset={8}
            // z-50 sits above the AI sub-header's z-20 sticky strip; without
            // it the portaled menu is clipped behind that strip when the trigger
            // is in the header session cluster.
            className="z-50 min-w-[180px] nm-popover-glass p-1.5"
          >
            <DropdownMenu.Label className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground">
              <User size={12} />
              Signed in as <span className="font-medium text-foreground">{user?.username}</span>
            </DropdownMenu.Label>
            <DropdownMenu.Separator className="my-1 h-px bg-border/60" />
            <DropdownMenu.Item
              onSelect={() => navigate('/settings')}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground data-[highlighted]:bg-foreground/10 data-[highlighted]:text-foreground transition-colors"
            >
              <Settings size={14} />
              Settings
            </DropdownMenu.Item>
            {user?.role === 'admin' && (
              // /admin/analytics is mounted in App.tsx but no UI links to it.
              // Surface it here so admins can reach the search-effectiveness,
              // content-gap, AI-usage, and knowledge-health dashboards without
              // having to know the URL. Enterprise gating still happens
              // server-side on each /admin/analytics/* endpoint.
              <DropdownMenu.Item
                onSelect={() => navigate('/admin/analytics')}
                className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground data-[highlighted]:bg-foreground/10 data-[highlighted]:text-foreground transition-colors"
              >
                <BarChart3 size={14} />
                Analytics
              </DropdownMenu.Item>
            )}
            <DropdownMenu.Item
              onSelect={openShortcuts}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground data-[highlighted]:bg-foreground/10 data-[highlighted]:text-foreground transition-colors"
            >
              <Keyboard size={14} />
              Keyboard Shortcuts
              <ShortcutHint shortcutId="shortcuts-help" className="ml-auto" />
            </DropdownMenu.Item>
            {/* #1402: the way back to a dismissed Getting Started checklist.
                It lives on the Pages overview, so this both un-dismisses it
                and goes there — landing on `/` with nothing new on screen
                would read as a dead menu item. */}
            <DropdownMenu.Item
              onSelect={() => {
                reopenOnboarding();
                navigate('/');
              }}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground data-[highlighted]:bg-foreground/10 data-[highlighted]:text-foreground transition-colors"
            >
              <Compass size={14} />
              Getting Started Guide
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="my-1 h-px bg-border/60" />
            <DropdownMenu.Item
              onSelect={() => setSignOutOpen(true)}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground data-[highlighted]:bg-foreground/10 data-[highlighted]:text-foreground transition-colors"
            >
              <LogOut size={14} />
              Sign out
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <ConfirmDialog
        open={signOutOpen}
        title="Sign out?"
        description="You will need to sign in again to use Compendiq."
        confirmLabel="Sign out"
        onConfirm={() => {
          setSignOutOpen(false);
          signOut(user?.id ?? null);
        }}
        onCancel={() => setSignOutOpen(false)}
      />
    </>
  );
}
