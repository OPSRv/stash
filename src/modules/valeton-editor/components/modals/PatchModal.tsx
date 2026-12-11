import { Button } from '../../../../shared/ui/Button';
import { toggleCTL } from '../../lib/actions';
import { BLOCKS } from '../../lib/blocks';
import { useStore } from '../../store/store';
import { Modal } from '../ui/Modal';

const CTL_ORDER = [0, 1, 2, 9, 3, 4, 5, 6, 7, 8];

export const PatchModal = ({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) => {
  const ctl = useStore((s) => s.ctl);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Patch Settings"
      dataId="patchModal"
      footer={
        <Button variant="soft" onClick={onClose}>
          Close
        </Button>
      }
    >
      <p className="mb-2 text-sm text-ve-dim">CTL</p>
      <div className="grid grid-cols-5 gap-2">
        {CTL_ORDER.map((b) => {
          const block = BLOCKS[b];
          const on = ctl[b];
          return (
            <button
              key={b}
              type="button"
              data-id={`${block.key}_ctl_btn`}
              className={`rounded-full px-2 py-2 text-body font-medium transition-colors ${
                on
                  ? 'bg-ve-accent text-[var(--accent-fg)]'
                  : 'bg-[var(--bg-elev)] text-ve-dim hover:bg-[var(--bg-hover)] hover:text-ve-text'
              }`}
              onClick={() => toggleCTL(block.key, !on)}
            >
              {block.label}
            </button>
          );
        })}
      </div>
    </Modal>
  );
};
