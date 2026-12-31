import { ServerProvider, useServer } from '@/contexts/ServerContext';
import { useEffect, useRef, useState } from 'react';
import { View, useColorScheme } from 'react-native';
import { useSettingsStore } from '@/store/useSettingsStore';
import { activeScheme, applyTheme, colors, styles } from '@/constants/theme';
import { Stack, SplashScreen, useRouter, usePathname, useNavigationContainerRef } from 'expo-router';
import { useFonts } from 'expo-font';
import { Figtree_400Regular } from '@expo-google-fonts/figtree/400Regular';
import { Figtree_600SemiBold } from '@expo-google-fonts/figtree/600SemiBold';
import { BricolageGrotesque_700Bold } from '@expo-google-fonts/bricolage-grotesque/700Bold';
import { SafeAreaView } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { PortalProvider } from '@/components/ui/Portal';
import { ToastHost } from '@/components/ui/Toast';
import { NetworkStatusBanner } from '@/components/ui/NetworkStatusBanner';
import * as SystemUI from 'expo-system-ui';
import semver from "semver";
import Constants from "expo-constants";
import UpdateRequiredModal from "@/components/UpdateRequiredModal";
import NewsAndUpdatesModal from "@/components/NewsAndUpdatesModal";
import { apiVersion } from '@/constants/url';
import * as Linking from 'expo-linking';
import { File } from 'expo-file-system';
import { parseICS } from '@/lib/ics';
import { useServicesStore } from '@/store/useServicesStore';
import { useImportStore } from '@/store/useImportStore';
import { useUpdateRequiredStore } from '@/store/useUpdateRequiredStore';
import { useAccountCacheReady } from '@/hooks/useAccountCacheReady';
import { fetchWithTimeout } from '@/lib/network';
import * as Sentry from '@sentry/react-native';
import { scrubBreadcrumb, scrubTelemetry } from '@musubi/types';

import { useMigrations } from 'drizzle-orm/expo-sqlite/migrator';
import { db } from '@/services/db';
import migrations from '@/drizzle/migrations';

SplashScreen.preventAutoHideAsync();

// Crash, error and performance reporting for this build of the app, to the
// publisher's Rustrak/Sentry (EXPO_PUBLIC_SENTRY_DSN at build time). Builds
// without it report nothing. No IP, cookies or request bodies; secrets in URLs
// (invite tokens, OAuth codes) are scrubbed.
const navigationIntegration = Sentry.reactNavigationIntegration();
const sentryDsn = process.env.EXPO_PUBLIC_SENTRY_DSN;
if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: __DEV__ ? 'development' : 'production',
    tracesSampleRate: 0.2,
    sendDefaultPii: false,
    integrations: [navigationIntegration],
    beforeSend: scrubTelemetry,
    beforeSendTransaction: scrubTelemetry,
    beforeBreadcrumb: scrubBreadcrumb,
    // The server is the user's choice, often not ours: no trace headers to it.
    tracePropagationTargets: [],
  });
}

// An .ics opened via the OS ("Open in Musubi") arrives as a file/content/http
// URL. Read it, parse the first event, and stash it for the calendar screen.
async function readIcs(url: string): Promise<string | null> {
  try {
    if (url.startsWith('http')) return await (await fetchWithTimeout(url)).text();
    return await new File(url).text(); // file:// (iOS inbox, Android file) + content:// (SAF)
  } catch {
    // ponytail: some Android OEMs reject File.text() on content://; fetch as fallback.
    try { return await (await fetchWithTimeout(url)).text(); } catch { return null; }
  }
}

async function handleIncomingUrl(url: string | null) {
  if (!url) return;
  // Only .ics imports here — app-links (/invite) stay with expo-router.
  const isIcs = /\.ics(\?|$)/i.test(url) || url.startsWith('content:') || url.startsWith('file:');
  if (!isIcs) return;
  const text = await readIcs(url);
  const draft = text ? parseICS(text) : null;
  if (draft) useImportStore.getState().setPending(draft);
}

function AppContent() {
  const { success: migrated, error: migError } = useMigrations(db, migrations);
  useEffect(() => {
    if (migError) console.error("Migration failed:", migError);
  }, [migError]);

  const { authClient, apiUrl } = useServer();
  const router = useRouter();

  const [loaded, error] = useFonts({
    Figtree_400Regular,
    Figtree_600SemiBold,
    BricolageGrotesque_700Bold,
  });

  const { data: session, isPending } = authClient.useSession();
  const accountCacheReady = useAccountCacheReady({ apiUrl, user: session?.user, isPending, migrated });

  const [versionChecked, setVersionChecked] = useState(false);
  const required = useUpdateRequiredStore((state) => state.required);
  const updateRequired = !!required && required.apiUrl === apiUrl;

  useEffect(() => {
    if (!apiUrl) {
      setVersionChecked(true);
      return;
    }
    fetchWithTimeout(`${apiUrl}/api/${apiVersion}/server`)
      .then(r => r.json())
      .then(({ minClientVersion, services }: { minClientVersion: string; services?: string[] }) => {
        // An answer without the version is an error page, not a server that offers everything.
        if (minClientVersion) useServicesStore.getState().learn(apiUrl, services);
        const clientVersion = Constants.expoConfig?.version ?? "0.0.0";
        if (semver.lt(clientVersion, minClientVersion)) {
          useUpdateRequiredStore.getState().require({ apiUrl, minClientVersion });
        }
      })
      .catch(() => { })
      .finally(() => setVersionChecked(true));
  }, [apiUrl]);

  const ready = (loaded || !!error) && !isPending && versionChecked && migrated && accountCacheReady;

  const everReady = useRef(false);
  if (ready) everReady.current = true;

  // The cold-start URL, resolved explicitly. `pathname` alone can't be trusted
  // here: expo-router processes the initial URL asynchronously, so at nav time
  // it may still read "/" even though the app was opened via an invite link —
  // the replace below would then close the invite screen right after it
  // flashed in. undefined = still resolving, null = no deep link.
  const [initialUrl, setInitialUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => { Linking.getInitialURL().then(u => setInitialUrl(u ?? null)); }, []);

  const navigated = useRef(false);
  const pathname = usePathname();
  useEffect(() => {
    if (!ready || navigated.current || updateRequired || initialUrl === undefined) return;
    navigated.current = true;
    // Cold start via a deep link (invite/[token], Android agenda widget, …)
    // lands on its own route — replacing it with the tabs would close the
    // screen under the user.
    const inviteStart = pathname.startsWith('/invite') || initialUrl?.includes('/invite/');
    const agendaStart = pathname === '/agenda' || initialUrl?.startsWith('musubi://agenda');
    const calendarStart = !!initialUrl?.startsWith('musubi:///?time=')
      || !!initialUrl?.startsWith('musubi:///?calendarWidgetId=')
      || !!initialUrl?.startsWith('musubi:///?widgetRefresh=')
      || !!initialUrl?.startsWith('musubi:///?widgetAdd=');
    const tasksStart = pathname === '/tasks' || !!initialUrl?.startsWith('musubi://tasks');
    // Invite routes handle signed-out users themselves: they persist the token,
    // open auth, then restore the invite after a successful sign-in/sign-up.
    // Keeping the route alive here also covers expo-router resolving the deep
    // link a moment after `pathname` initially reported "/".
    if (inviteStart || (session && (agendaStart || calendarStart || tasksStart))) return;
    router.replace(session ? '/(tabs)' : '/(auth)/welcome');
  }, [ready, updateRequired, initialUrl, pathname, router, session]);

  useEffect(() => {
    if (ready) SplashScreen.hideAsync();
  }, [ready]);

  // Handle .ics files opened via the OS (cold start + while running).
  useEffect(() => {
    Linking.getInitialURL().then(handleIncomingUrl);
    const sub = Linking.addEventListener('url', ({ url }) => handleIncomingUrl(url));
    return () => sub.remove();
  }, []);

  if (!accountCacheReady) return null;
  if (!everReady.current) return null;

  if (updateRequired) {
    return (
      <UpdateRequiredModal
        currentVersion={Constants.expoConfig?.version ?? "0.0.0"}
        requiredVersion={required.minClientVersion}
      />
    );
  }

  return (
    <>
      <Stack screenOptions={{ statusBarStyle: activeScheme === 'dark' ? 'light' : 'dark', navigationBarHidden: true, headerShown: false, contentStyle: { backgroundColor: colors.surfaceCanvas } }} />
      {session ? <NewsAndUpdatesModal /> : null}
    </>
  );
}

function AppLoader() {
  const { apiUrl } = useServer();

  // Theme comes straight from the settings store, which seeds itself
  // SYNCHRONOUSLY from the local SQLite snapshot (see useSettingsStore) — the
  // very first frame is already in the last-known theme, no flash of the
  // system theme (or a blank window) while anything loads.

  // Resolve the theme: user preference wins, "system" follows the device.
  const deviceScheme = useColorScheme();
  const themePref = useSettingsStore(s => s.theme);
  const scheme = themePref === 'system' ? (deviceScheme === 'light' ? 'light' : 'dark') : themePref;

  // Swap the palette BEFORE children render. Plain call, NOT useMemo — the
  // React Compiler assumes memo callbacks are pure and eliminates unused ones,
  // which silently dropped this side effect. Idempotent, so calling every
  // render is fine; key={scheme} below remounts the tree to repaint.
  applyTheme(scheme);

  useEffect(() => {
    SystemUI.setBackgroundColorAsync(colors.surfaceCanvas);
  }, [scheme]);

  return (
    // Status bar style is driven by the root Stack's `statusBarStyle` (VC-based,
    // needs UIViewControllerBasedStatusBarAppearance=YES). We deliberately do NOT
    // also mount expo-status-bar's <StatusBar> — that's the imperative
    // RCTStatusBarManager path, which requires the key be NO and conflicts.
    <SafeAreaView key={scheme} style={styles.screen} edges={['top', 'left', 'right']}>
      <NetworkStatusBanner />
      <View style={{ flex: 1, backgroundColor: colors.surfaceCanvas }}>
        <AppContent key={apiUrl ?? 'loading'} />
      </View>
    </SafeAreaView>
  );
}

function RootLayout() {
  // Screen changes become navigation transactions in performance traces.
  const navigationRef = useNavigationContainerRef();
  useEffect(() => {
    navigationIntegration.registerNavigationContainer(navigationRef);
  }, [navigationRef]);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ServerProvider>
        {/* Portal host lives here — under ServerProvider (portaled modals keep
            useServer) and SafeAreaProvider (expo-router root, above), and its
            overlay host renders above AppLoader = above every screen. */}
        <PortalProvider>
          <AppLoader />
        </PortalProvider>
      </ServerProvider>
      <ToastHost />
    </GestureHandlerRootView>
  );
}

export default Sentry.wrap(RootLayout);
