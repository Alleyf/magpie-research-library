// An edit followed by undo, or a retry, can have the same key but a newer version.
export function currentParseEntries(draft, key, version, { hidden, stopped } = {}) {
  if (hidden || stopped || !draft?.entries?.length) return null;
  if (draft.key !== key || draft.version !== version) return null;
  return draft.entries;
}
