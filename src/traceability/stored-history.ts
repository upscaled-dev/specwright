const VERSION = 1;

export function isPossibleStoredRecord(value: unknown): value is object | string {
  return typeof value === "string" ? value.trim() !== "" : typeof value === "object" && value !== null;
}

export function storedRunIdentity(id: string): string {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : id;
}

function readVersion(value: unknown): { readonly version?: unknown; readonly data: unknown } {
  if (typeof value !== "object" || value === null || !("version" in value)) {return { data: value };}
  const { version, ...data } = value;
  return { version, data };
}

export function openStoredHistory<T extends object>(
  value: unknown,
  read: (value: unknown) => T | undefined,
  identity: (entry: T) => string,
) {
  const candidates: readonly unknown[] = Array.isArray(value) ? value : [];
  const slots = candidates.map((raw) => {
    const { version, data } = readVersion(raw);
    const known = version === undefined || version === VERSION ? read(data) : undefined;
    return { raw, known, version };
  });
  const unversioned = new Set(slots.flatMap(({ version, known }) =>
    (known !== undefined && version === undefined ? [identity(known)] : [])
  ));
  const layout = slots.map(({ raw, known }) => (known === undefined ? { raw } : { key: identity(known) })).reverse();
  const unfamiliar = slots.flatMap(({ known, raw }) => (known === undefined ? [raw] : []));
  const serialize = (entry: T): T | (T & { readonly version: number }) =>
    (unversioned.has(identity(entry)) ? entry : { ...entry, version: VERSION });

  // Anchor unfamiliar records to the next surviving known record. New records can prepend and
  // old known records can expire without reversing the history around an unfamiliar entry.
  const merge = (known: readonly T[]): unknown[] => {
    const positions = new Map(known.map((entry, index) => [identity(entry), index]));
    const before = new Map<number, unknown[]>();
    let position = known.length;
    for (const slot of layout) {
      if (slot.key !== undefined) {
        position = positions.get(slot.key) ?? position;
      } else {
        const bucket = before.get(position) ?? [];
        bucket.push(slot.raw);
        before.set(position, bucket);
      }
    }
    const records = known.flatMap((entry, index) => [...before.get(index)?.reverse() ?? [], serialize(entry)]);
    return [...records, ...before.get(known.length)?.reverse() ?? []];
  };

  return { slots, history: { unfamiliar, writable: value === undefined || Array.isArray(value), serialize, merge } };
}
