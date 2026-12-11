import { type ReactNode, useEffect } from 'react';
import { IconButton } from '../../../../shared/ui/IconButton';

interface Props {
  open: boolean;
  title?: string;
  onClose: () => void;
  /** static — не закривати кліком по підкладці (як loadModal). */
  staticBackdrop?: boolean;
  hideClose?: boolean;
  dataId?: string;
  children: ReactNode;
  footer?: ReactNode;
  /** `wide` = 672 px panel (tuner: meter + fretboard). */
  wide?: boolean;
}

/** Модалка на React (замість Bootstrap JS). */
export const Modal = ({
  open,
  title,
  onClose,
  staticBackdrop,
  hideClose,
  dataId,
  children,
  footer,
  wide = false,
}: Props) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !staticBackdrop) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, staticBackdrop, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      onMouseDown={() => !staticBackdrop && onClose()}
    >
      <div
        data-id={dataId}
        className={`ve-panel ve-modal w-full ${wide ? 'max-w-2xl' : 'max-w-md'}`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {(title || !hideClose) && (
          <div className="flex items-center justify-between px-5 pt-5 pb-2">
            <h2 className="text-title font-medium t-primary">{title}</h2>
            {!hideClose && (
              <IconButton title="Close" onClick={onClose}>
                <span aria-hidden className="text-xl leading-none">
                  ×
                </span>
              </IconButton>
            )}
          </div>
        )}
        <div className="max-h-[72vh] overflow-y-auto px-5 py-3">{children}</div>
        {footer && (
          <div className="flex justify-end gap-2 px-5 pt-2 pb-5">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};
