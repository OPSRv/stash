import { Button } from '../../../../shared/ui/Button';
import { useState } from 'react';
import { Checkbox } from '../../../../shared/ui/Checkbox';
import { PedalSelect } from '../../../../shared/ui/PedalSelect';
import { transferBlock } from '../../lib/blockClipboard';
import type { BlockConfig } from '../../lib/blocks';
import { useStore } from '../../store/store';
import { useNotify } from '../useNotify';
import { Modal } from '../ui/Modal';

/** «Copy <BLOCK> to patch…»: обрати цільовий патч і (за замовчуванням)
    одразу зберегти його. Редактор лишається на цільовому патчі. */
export const SendBlockModal = ({
  block,
  open,
  onClose,
}: {
  block: BlockConfig;
  open: boolean;
  onClose: () => void;
}) => {
  const patchNames = useStore((s) => s.patchNames);
  const current = useStore((s) => s.currentPatchNumber);
  const dirty = useStore((s) => s.saveEnabled);
  const notify = useNotify();

  const [target, setTarget] = useState(() => (current + 1) % 100);
  const [save, setSave] = useState(true);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    await notify(() => transferBlock({ key: block.key, toPatch: target, save }));
    setBusy(false);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Copy ${block.label} to patch`}
      dataId="sendBlockModal"
      footer={
        <>
          <Button variant="soft" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="solid"
            tone="accent"
            data-id="send_block_apply"
            disabled={busy || target === current}
            onClick={run}
          >
            {busy ? 'Copying…' : save ? 'Copy & Save' : 'Copy'}
          </Button>
        </>
      }
    >
      <p className="mb-1 text-sm text-ve-dim">Target patch</p>
      <PedalSelect
        dataId="send_block_target"
        value={target}
        options={patchNames
          .map((n, i) => ({ value: i, label: `${String(i).padStart(2, '0')} · ${n}` }))
          .filter((o) => o.value !== current)}
        onChange={setTarget}
      />
      <div className="mt-3">
        <Checkbox
          checked={save}
          onChange={setSave}
          label="Save the target patch on the device"
        />
      </div>
      <p className="mt-3 text-meta text-ve-dim">
        The editor switches to the target patch so you can hear the result.
        {dirty && ' Unsaved edits on the current patch will be discarded.'}
      </p>
    </Modal>
  );
};
