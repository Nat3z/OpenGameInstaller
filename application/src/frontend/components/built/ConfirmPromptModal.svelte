<script lang="ts">
import ButtonModal from '@/frontend/components/modal/ButtonModal.svelte';
import Modal from '@/frontend/components/modal/Modal.svelte';
import TitleModal from '@/frontend/components/modal/TitleModal.svelte';

/** A host `Confirm` prompt ("launch anyway?", "close Steam?"); first answer wins. */
type ConfirmPrompt = {
  id: string;
  title: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel: string;
  reply: (confirmed: boolean) => Promise<void>;
};

let queue: ConfirmPrompt[] = $state([]);
let current = $derived(queue[0]);

document.addEventListener('confirm-asked', (event) => {
  if (!(event instanceof CustomEvent)) return;
  const prompt = event.detail as ConfirmPrompt;
  if (!queue.some((queued) => queued.id === prompt.id))
    queue = [...queue, prompt];
});
// Answered elsewhere, or cancelled by the host.
document.addEventListener('input-closed', (event) => {
  if (!(event instanceof CustomEvent)) return;
  queue = queue.filter((prompt) => prompt.id !== event.detail.id);
});

function answer(confirmed: boolean) {
  if (!current) return;
  const prompt = current;
  queue = queue.slice(1);
  void prompt.reply(confirmed).catch(() => undefined);
}
</script>

{#if current}
  <Modal
    open={true}
    size="small"
    priority="urgent"
    closeOnOverlayClick={false}
    onClose={() => answer(false)}
  >
    <TitleModal title={current.title} />
    <p class="mb-2 text-sm text-accent-dark">{current.message}</p>
    {#if current.detail}
      <p class="mb-4 text-sm text-accent-dark">{current.detail}</p>
    {/if}
    <div class="flex flex-row gap-3">
      <ButtonModal
        text={current.confirmLabel}
        variant="primary"
        onclick={() => answer(true)}
      />
      <ButtonModal
        text={current.cancelLabel}
        variant="secondary"
        onclick={() => answer(false)}
      />
    </div>
  </Modal>
{/if}
