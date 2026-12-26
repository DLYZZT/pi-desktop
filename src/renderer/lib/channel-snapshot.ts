import type { ChannelStatus, ChannelsSnapshot, ChannelBindingChange } from "@shared/channel-types";

/** A heartbeat already contains the complete status. Avoid fetching every account and its credentials again. */
export function withChannelStatus(snapshot: ChannelsSnapshot, status: ChannelStatus): ChannelsSnapshot {
  if (!snapshot.accounts.some((account) => account.id === status.accountId)) return snapshot;
  return {
    ...snapshot,
    statuses: [...snapshot.statuses.filter((item) => item.accountId !== status.accountId), status],
  };
}

/** The host already broadcasts the saved binding. A second snapshot can race the next edit. */
export function withChannelBinding(snapshot: ChannelsSnapshot, change: ChannelBindingChange): ChannelsSnapshot {
  const { bindingId, binding } = change;
  const index = snapshot.bindings.findIndex((item) => item.id === bindingId);
  if (change.action === "delete") {
    if (index === -1) return snapshot;
    return { ...snapshot, bindings: snapshot.bindings.filter((item) => item.id !== bindingId) };
  }
  if (!binding || binding.id !== bindingId) return snapshot;
  const bindings = [...snapshot.bindings];
  if (index === -1) bindings.push(binding);
  else bindings[index] = binding;
  return { ...snapshot, bindings };
}
