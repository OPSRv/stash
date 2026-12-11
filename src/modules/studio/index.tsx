import { lazy } from 'react';
import type { ModuleDefinition } from '../types';

const load = () => import('./StudioShell').then((m) => ({ default: m.StudioShell }));

export const studioModule: ModuleDefinition = {
  id: 'studio',
  title: 'Studio',
  PopupView: lazy(load),
  preloadPopup: load,
};
