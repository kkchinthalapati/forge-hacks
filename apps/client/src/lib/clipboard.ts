/** `navigator.clipboard` is undefined on plain-http LAN origins, so callers get a rejection, not a crash. */
export async function copyText(text: string): Promise<void> {
  if (!navigator.clipboard) throw new Error('Clipboard unavailable');
  await navigator.clipboard.writeText(text);
}
