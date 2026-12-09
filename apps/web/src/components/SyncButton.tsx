import { ActionIcon, Button, Group, Menu, Text, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api, ok, type Sync, send } from "../api.ts";
import { accessOf } from "../lib/access.ts";
import { timeAgo } from "../lib/format.ts";
import { useNow } from "../lib/useNow.ts";
import { accountQuery, cardsQuery, logicalCardsQuery } from "../queries.ts";

/** Without the error, either because none was recorded or because it's about the whole account. */
const NO_ERROR = "No error to show.";

/**
 * Refreshes 2fiat's live balances: one request, which the server makes at most once a minute per account. On
 * success the cards are refetched, so "balance now" shows the result.
 */
function useBalanceRefresh(accountId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => send(api.accounts[":accountId"].balances.$post({ param: { accountId } })),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: cardsQuery(accountId).queryKey }),
        queryClient.invalidateQueries({ queryKey: logicalCardsQuery(accountId).queryKey }),
      ]),
  });
}

/**
 * Refresh for everyone, which fetches the live balances; owners also get a menu with a full sync, which pulls every
 * new row and can take minutes. The balances refresh when an account is opened too, and quietly: a failure there
 * only shows if asked for with the button.
 *
 * The account's `lastSync` is the source of truth for a full sync: while it's running, the account is polled every
 * second, so a sync started elsewhere (or before a reload) shows too. When it finishes, all of the account's data is
 * refetched.
 */
export function SyncButton({ accountId }: { accountId: string }) {
  const queryClient = useQueryClient();
  const { data: account } = useQuery({
    ...accountQuery(accountId),
    refetchInterval: (q) => (q.state.data?.lastSync?.status === "running" ? 1000 : false),
  });
  const { data: logicalCards } = useQuery(logicalCardsQuery(accountId));
  const start = useMutation({
    mutationFn: () => ok(api.accounts[":accountId"].syncs.$post({ param: { accountId } })),
    onSuccess: (sync) =>
      queryClient.setQueryData(accountQuery(accountId).queryKey, (a) => a && { ...a, lastSync: sync }),
    onError: (error) =>
      notifications.show({ color: "red", title: "Couldn't start a sync", message: error.message }),
  });
  const refresh = useBalanceRefresh(accountId);

  const access = account ? accessOf(account.access) : undefined;
  const canRefresh = !!access?.canOnAnyCard("card.refreshBalance") && account?.archivedAt === null;

  // Once per account opened, like 2fiat's own site does on every page load.
  const autoRefreshed = useRef<string>(undefined);
  const { mutate: refreshQuietly } = refresh;
  useEffect(() => {
    if (!canRefresh || autoRefreshed.current === accountId) return;
    autoRefreshed.current = accountId;
    refreshQuietly();
  }, [accountId, canRefresh, refreshQuietly]);

  const sync = account?.lastSync ?? null;
  const previous = useRef<{ accountId: string; sync: Sync | null }>(undefined);
  useEffect(() => {
    const before = previous.current;
    previous.current = { accountId, sync };
    if (before?.accountId !== accountId || before.sync?.status !== "running" || sync?.status === "running")
      return;
    if (sync?.id !== before.sync.id) return;
    void queryClient.invalidateQueries({ queryKey: ["accounts"] });
    if (sync.status === "ok") {
      notifications.show({
        color: "green",
        title: "Synced",
        message: describeRows(sync) ?? "The account is up to date.",
      });
    } else {
      notifications.show({
        color: "red",
        title: `Sync failed${sync.failedStage ? ` at ${sync.failedStage}` : ""}`,
        message: sync.error ?? NO_ERROR,
        autoClose: false,
      });
    }
  }, [accountId, sync, queryClient]);

  if (!account || account.archivedAt !== null || !access) return null;
  const running = sync?.status === "running" || start.isPending;
  const canSync = access.can("account.sync");
  const liveAt = (logicalCards ?? [])
    .flatMap((l) => (l.live ? [l.live.asOf] : []))
    .toSorted()
    .at(-1);

  const refreshNow = () =>
    refresh.mutate(undefined, {
      onError: (error) =>
        notifications.show({ color: "red", title: "Couldn't refresh the balances", message: error.message }),
    });
  const join = canSync ? { borderTopRightRadius: 0, borderBottomRightRadius: 0 } : undefined;

  return (
    <Group gap="xs" wrap="nowrap">
      <Group gap={4} wrap="nowrap">
        {liveAt && <BalanceStatus at={liveAt} />}
        <SyncStatus sync={sync} />
      </Group>
      {canRefresh && (
        <Group gap={0} wrap="nowrap">
          <Button size="xs" variant="light" loading={refresh.isPending} onClick={refreshNow} style={join}>
            Refresh
          </Button>
          {canSync && (
            <Menu position="bottom-end" width={260}>
              <Menu.Target>
                <ActionIcon
                  size={30}
                  variant="light"
                  loading={running}
                  aria-label="More ways to sync"
                  style={{
                    borderTopLeftRadius: 0,
                    borderBottomLeftRadius: 0,
                    borderLeft: "1px solid var(--mantine-color-body)",
                  }}
                >
                  <Chevron />
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item disabled={running} onClick={() => start.mutate()}>
                  <Text size="sm">Full sync</Text>
                  <Text size="xs" c="dimmed">
                    Pulls all new transactions from 2fiat. Can take minutes.
                  </Text>
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
        </Group>
      )}
    </Group>
  );
}

function Chevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path
        d="M2.5 4.5 6 8l3.5-3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function BalanceStatus({ at }: { at: string }) {
  const now = useNow(15_000);
  return (
    <Text size="xs" c="dimmed" visibleFrom="md">
      Balance {timeAgo(at, now)} ·
    </Text>
  );
}

function SyncStatus({ sync }: { sync: Sync | null }) {
  const now = useNow(15_000);
  if (!sync) {
    return (
      <Text size="xs" c="dimmed" visibleFrom="md">
        Never synced
      </Text>
    );
  }
  if (sync.status === "running") {
    return (
      <Text size="xs" c="dimmed" visibleFrom="md">
        Syncing…
      </Text>
    );
  }
  const when = timeAgo(sync.finishedAt ?? sync.startedAt, now);
  if (sync.status === "failed") {
    return (
      <Tooltip label={sync.error ?? NO_ERROR} multiline w={320}>
        <Text size="xs" c="red" visibleFrom="md">
          Sync failed {when}
        </Text>
      </Tooltip>
    );
  }
  const synced = (
    <Text size="xs" c="dimmed" visibleFrom="md">
      Synced {when}
    </Text>
  );
  const rows = describeRows(sync);
  return rows ? <Tooltip label={rows}>{synced}</Tooltip> : synced;
}

/** What a sync did, for those who get to see it: it covers the whole account. */
function describeRows(sync: Sync) {
  if (sync.rowsNew === null) return undefined;
  const parts = [`${sync.rowsNew} new`, `${sync.rowsUpdated} changed`];
  if ((sync.rowsMissing ?? 0) > 0) parts.push(`${sync.rowsMissing} missing`);
  return `${parts.join(", ")} rows`;
}
