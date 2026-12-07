import { Button } from '@/components/ui/button';
import { ErrorState, LoadingState } from '@/components/ui/feedback-states';
import { useWorkspace } from './WorkspaceContext';
import { AdminPortalDialog } from './dialogs/AdminPortalDialog';
import { CommandPaletteDialog } from './dialogs/CommandPaletteDialog';
import { CountDialogs } from './dialogs/CountDialogs';
import { InventoryDialogs } from './dialogs/InventoryDialogs';
import { MovementDialogs } from './dialogs/MovementDialogs';

export function WorkspaceDialogs() {
  const { sharedModalPending, sharedError, retrySharedData, setModalOpen } = useWorkspace();
  return (
    <>
      <CountDialogs />
      <CommandPaletteDialog />
      {sharedModalPending ? (
        <section aria-label="Preparing your action" className="fixed inset-x-3 bottom-3 z-50 space-y-2 rounded-lg border bg-card p-3 shadow-lg sm:left-auto sm:w-80">
          {sharedError
            ? <ErrorState title="Could not load workspace data" description={sharedError} onRetry={retrySharedData} />
            : <LoadingState label="Loading workspace data…" className="min-h-0 flex-row justify-start" />}
          <Button variant="outline" size="sm" onClick={() => setModalOpen(null)}>Cancel action</Button>
        </section>
      ) : (
        <>
          <MovementDialogs />
          <InventoryDialogs />
        </>
      )}
      <AdminPortalDialog />
    </>
  );
}
