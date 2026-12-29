import React, { useState } from 'react';
import { FileText } from 'lucide-react';
import { Button } from './ui.tsx';

/** Opens the printable evidence report for a mission. */
export const EvidenceButton: React.FC<{ missionId: string; onError: (message: string) => void; size?: 'sm' | 'md' }> = ({ missionId, onError, size = 'md' }) => {
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      const { openEvidenceReport } = await import('../lib/evidence.ts');
      await openEvidenceReport(missionId);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button variant="secondary" size={size} busy={busy} icon={<FileText className="h-3.5 w-3.5" />} onClick={() => void open()}>
      Evidence report
    </Button>
  );
};
