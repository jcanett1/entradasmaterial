export interface KitteoLocationDeleteCandidate {
  status?: string | null;
  part_number?: string | null;
  items?: readonly unknown[] | null;
}

export function canDeleteKitteoLocation(location: KitteoLocationDeleteCandidate): boolean {
  return location.status === 'disponible'
    && !location.part_number?.trim()
    && (location.items?.length ?? 0) === 0;
}
