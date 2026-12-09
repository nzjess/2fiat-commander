import { Group, Text, Tooltip } from "@mantine/core";
import type { LogicalCard } from "../api.ts";
import { timeAgo } from "../lib/format.ts";
import { useNow } from "../lib/useNow.ts";
import { Amount } from "./Money.tsx";

/**
 * What 2fiat shows the card holds now, from a live refresh newer than the last sync, and how far that has moved
 * since: activity the next sync will bring in. Nothing when the synced balance is the latest.
 */
export function LiveBalance({ logical, size = "sm" }: { logical: LogicalCard; size?: "xs" | "sm" }) {
  const now = useNow(15_000);
  const live = logical.live;
  if (!live) return null;
  return (
    <Tooltip
      multiline
      w={300}
      label="2fiat's balance as of the last refresh. The activity behind any change arrives with the next sync, so it isn't reconciled yet."
    >
      <Group gap={6} wrap="nowrap">
        <Text size={size} fw={600}>
          Now <Amount cents={live.cents} at={null} />
        </Text>
        <Text size={size} c="dimmed">
          · {timeAgo(live.asOf, now)}
          {live.sinceSyncCents !== 0 && (
            <>
              {" · "}
              <Amount cents={live.sinceSyncCents} at={null} signed /> since the last sync
            </>
          )}
        </Text>
      </Group>
    </Tooltip>
  );
}
