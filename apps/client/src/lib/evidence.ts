import { getActiveAuth } from './api.ts';

/** Opens the mission's evidence report in a new tab. The page is one self-contained file to save or send. */
export async function openEvidenceReport(missionId: string): Promise<void> {
  // Opened before the request so the browser still ties it to the click and does not block it.
  const tab = window.open('', '_blank');
  try {
    const res = await fetch(`/api/missions/${encodeURIComponent(missionId)}/evidence`, {
      headers: { Authorization: `Bearer ${getActiveAuth().token ?? ''}` },
    });
    if (!res.ok) throw new Error(`The evidence report could not be built (${res.status}).`);
    const url = URL.createObjectURL(await res.blob());
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      const link = document.createElement('a');
      link.href = url;
      link.download = 'forge-evidence.html';
      link.click();
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    tab?.close();
    throw err;
  }
}
