import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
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
        <Dialog open onOpenChange={(open) => { if (!open) setModalOpen(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Preparing your action</DialogTitle>
              <DialogDescription>Loading the inventory data this action needs.</DialogDescription>
            </DialogHeader>
            {sharedError
              ? <ErrorState title="Could not load workspace data" description={sharedError} onRetry={retrySharedData} />
              : <LoadingState label="Loading workspace data…" />}
          </DialogContent>
        </Dialog>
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
