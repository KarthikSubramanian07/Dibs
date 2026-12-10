import { useMeasured } from '../../data/load';
import type { MeasuredFile } from '../../data/schema';

/** A measured file, or null while it loads or when the index does not list it. */
export function useDigest<T>(files: MeasuredFile[], path: string): T | null {
  const listed = files.some((file) => file.path === path);
  const doc = useMeasured<T>(listed ? path : null);
  return doc.status === 'ok' ? doc.data : null;
}
