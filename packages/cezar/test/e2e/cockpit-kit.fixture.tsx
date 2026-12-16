import { Button, TablePage, useActiveProjectId, pluginApiRequest, type StatusPresentation } from '@hearsay-tools/squawk/cockpit-kit';

// External screen source: only the public declaration, with no cockpit aliases or web sources.
export default function Notes() {
  const project = useActiveProjectId();
  const load = () => pluginApiRequest<StatusPresentation>('/notes');
  return <TablePage route="notes" density="sparse" header={{ title: project }}>
    <Button onClick={load}>Load notes</Button>
  </TablePage>;
}
