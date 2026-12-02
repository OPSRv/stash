import { useCallback } from 'react';
import { useToast } from '../../../shared/ui/Toast';

/** Запустити дію, що повертає людський підсумок, і показати його тостом
    (помилку — червоним тостом). Для copy/paste/transfer блоків і пресетів. */
export const useNotify = () => {
  const { toast } = useToast();
  return useCallback(
    async (action: () => Promise<string>) => {
      try {
        toast({ title: await action(), variant: 'success' });
      } catch (e) {
        toast({ title: e instanceof Error ? e.message : String(e), variant: 'error' });
      }
    },
    [toast],
  );
};
