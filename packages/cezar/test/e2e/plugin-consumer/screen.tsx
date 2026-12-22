import { useEffect, useState } from 'react';
import { Button, pluginApiRequest, useActiveProjectId } from '@hearsay-tools/squawk/cockpit-kit';

/** A screen as an author writes it: only the public browser entry. */
export default function Notes() {
  const project = useActiveProjectId();
  const [notes, setNotes] = useState('pending');
  const load = () => pluginApiRequest<{ text: string }>('/notes').then(reply => setNotes(reply.text), error => setNotes(String(error)));
  useEffect(() => { void load(); }, []);
  return <section><p>{`${project}: ${notes}`}</p><Button onClick={load}>Reload</Button></section>;
}
