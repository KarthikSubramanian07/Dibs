import type { ReactNode } from 'react';

import type { Loaded } from '../data/load';

/** A plain statement that something is not there, and what would put it there. */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty" role="status">
      <p className="empty__title">{title}</p>
      {children}
    </div>
  );
}

interface DataGateProps<T> {
  loaded: Loaded<T>;
  /** Shown when the file does not exist yet. */
  missing: ReactNode;
  children: (data: T) => ReactNode;
}

/** Renders a dataset when it is there, and says so plainly when it is not. */
export function DataGate<T>({ loaded, missing, children }: DataGateProps<T>) {
  if (loaded.status === 'loading') return <div aria-busy="true" style={{ minHeight: '6rem' }} />;
  if (loaded.status === 'missing') return <>{missing}</>;
  if (loaded.status === 'error') {
    return (
      <Empty title="This data could not be read.">
        <p>{loaded.message}</p>
      </Empty>
    );
  }
  return <>{children(loaded.data)}</>;
}
